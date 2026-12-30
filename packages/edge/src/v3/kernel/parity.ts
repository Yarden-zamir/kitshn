// The operational read and action routes of the v3 map (WP4.5A): History, Jobs, notifications, Web Push devices,
// "Sign out everywhere" (K-110), machines and the Library. Reads never write SQLite. The machine join and its key
// codes (join.ts) change the graph outside `/op`, because a machine is no Member before it joins.
import { MAX_SMALL_BODY_BYTES } from "@kitshn/core/client";
import { readLimited } from "../shared/read-limited.ts";
import {
  BUILT_IN_ISSUE_KINDS,
  ISSUE_KIND_PATTERN,
  KITSHN_ROOM_ID,
  cardTarget,
  checkK105,
  effectiveAudience,
  everyoneViews,
  isIssueMuted,
  isRecord,
  issueMuteKey,
  opPatternCovers,
  parseIssueMuteKey,
  type CardIssue,
  type CapabilityKey,
  type CapabilityRules,
  type Card,
  type CardId,
  type Graph,
  type MemberId,
  type RouteOpName,
  workloadDriver,
  capabilityConfig,
  cardLook,
  isMachineCard,
  targetKey,
  wantWords,
  base64url,
  unbase64url,
  QUIET_HOURS,
  jobExecution,
  isPlaceCard,
} from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import { FAILED_JOB_STATES } from "@kitshn/core/history";
import { Option, Schema } from "effect";
import * as store from "../db/store.ts";
import { goneApp } from "../oauth/connections.ts";
import { MCP_OAUTH_KEY } from "../reconcile/mcp-oauth.ts";
import { PUBLIC_OP_KEY } from "../reconcile/plan.ts";
import { CALLS_PER_RUN, type CfApiClient } from "../reconcile/engine.ts";
import { askedAudience, askTarget, decodeSpec, typedFor } from "./asks.ts";
import { sha256Hex } from "../shared/sha256.ts";
import { answerableAsks } from "./ask-state.ts";
import { notChecked } from "./commit-checks.ts";
import { signOutEverybody } from "./content.ts";
import { encodePatch } from "./changes.ts";
import { endCodes } from "./join.ts";
import { cardTitle, loadGraph, nameOf, readingGraph, reviewGraph } from "./graph.ts";
import { ACCESS_KIND } from "./kinds.ts";
import {
  changeDetail,
  goneNames,
  history,
  HISTORY_LOOKS,
  NO_MEMBERS,
  type HistoryContext,
} from "./history.ts";
import { jobsFor } from "./job-builds.ts";
import { SHOWN_JOB, jobReader, showsJob, shownJobArgs } from "./job-view.ts";
import { shownGraph, shownText } from "./shown-members.ts";
import { placeMachines } from "./connect.ts";
import { describePlace } from "./placement.ts";
import { error } from "./router.ts";
import { generateVapidJwk } from "./push.ts";
import { Quiet, quietHours, ringing, timesSaid, type Thing, type Told } from "./quiet.ts";
import type { LibraryItem } from "../shared/reads.ts";
import { READ_MAP, canReadState, holdsTopRoom, seesKey, seesTarget, visibleGraph } from "./state.ts";
import type { FailureTells } from "./schedules.ts";
import { cardIssuesOf, seesCard } from "./stats.ts";
import type { EndedDelivery } from "./pubsub.ts";

/** Whether a daemon of a place is connected now, and the version that it reported. */
export interface MachineStatus {
  readonly online: boolean;
  readonly version: string | null;
  readonly os?: string | null;
}

export interface ParityContext {
  readonly checkSiteFiles?: import("./workload-placement.ts").CheckSiteFiles;
  readonly sql: SqlStorage;
  readonly graph: Graph;
  readonly viewer: MemberId;
  readonly now: number;
  readonly machineStatus: (placeId: CardId) => MachineStatus;
  /** The rules of each capability, with those of plugins, as `change.undo` reads them. */
  readonly capabilityRules: (key: CapabilityKey) => CapabilityRules;
  /** The requests of several people, as their pages show them to this viewer (`HistoryContext.requests`). */
  readonly requests?: () => HistoryContext["requests"];
}

/** Reads answer bare JSON, like `/api/state`; actions answer `{ ok, data }`, like `PUT /api/layout`. */
const ok = (data: unknown, status = 200) => Response.json({ ok: true, data }, { status });

/** A small JSON body. None: it does not fit `schema` or passes `max`. */
export async function readBody<S extends Schema.Decoder<unknown>>(
  request: Request,
  schema: S,
  max = MAX_SMALL_BODY_BYTES,
) {
  try {
    const bytes = await readLimited(request.body, max);
    if (bytes === null) return Option.none();
    return Schema.decodeUnknownOption(schema)(JSON.parse(new TextDecoder().decode(bytes)));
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

/** The cards that a viewer reaches: every card for a reader of the whole map, else the ones that `effectiveAudience` gives them. */
const reachableCards = ({ graph, viewer, now }: Pick<ParityContext, "graph" | "viewer" | "now">) =>
  holdsTopRoom(graph, viewer, READ_MAP, now)
    ? [...graph.cards.values()]
    : visibleGraph(graph, viewer, now).cards;

/** Routes one parity request, or answers 404 for a path under a parity root that has no route. */
export async function parityRoute(request: Request, path: string, context: ParityContext): Promise<Response> {
  const method = request.method;
  // An owner route is no op, so its check on the top Room names the route in the shape of an op name.
  const ownerOnly = (name: RouteOpName, run: () => Response | Promise<Response>) =>
    holdsTopRoom(context.graph, context.viewer, name, context.now)
      ? run()
      : error(403, "refused", `Only a member with control on the Room ${KITSHN_ROOM_ID} reads or does this.`);

  if (path === "/api/changes" && method === "GET")
    return ownerOnly("change.read", () => changes(request, context));
  if (path.startsWith(CHANGE_PREFIX) && method === "GET")
    return ownerOnly("change.read", () => {
      const id = safeDecode(path.slice(CHANGE_PREFIX.length));
      return id === null ? error(400, "invalid", "Invalid change id.") : changeDetail(context, id);
    });
  if (path === "/api/history" && method === "GET")
    return history(request, {
      ...context,
      requests: context.requests?.() ?? null,
      includeChanges: holdsTopRoom(context.graph, context.viewer, "change.read", context.now),
      shown: shownGraph(context.graph, context.viewer, context.now),
      reader: jobReader(context.graph, context.viewer, context.now),
    });
  if (path === "/api/jobs" && method === "GET") return jobs(request, context);
  if (path.startsWith(RUN_PREFIX) && method === "GET") return runOf(path.slice(RUN_PREFIX.length), context);
  if (path === "/api/notifications" && method === "GET") return notifications(context);
  if (path === "/api/notifications/mute" && method === "POST") return mute(request, context);
  if (path === "/api/notifications/quiet" && method === "POST") return quiet(request, context);
  if (path === "/api/push" && method === "GET") return pushDevices(context);
  if (path === "/api/push/subscribe" && method === "POST") return subscribe(request, context);
  if (path.startsWith(PUSH_DELETE_PREFIX) && method === "DELETE")
    return unsubscribe(decodeURIComponent(path.slice(PUSH_DELETE_PREFIX.length)), context);
  if (path === "/api/machines" && method === "GET") return ownerOnly("machine.read", () => machines(context));
  if (path === "/api/library" && method === "GET") return library(context);
  return error(404, "not-found", `No route ${method} ${path}.`);
}

// ── History ─────────────────────────────────────────────────────────────────

const CHANGE_PREFIX = "/api/changes/";

/** A path part with its percent-encoding undone; null when the encoding is broken. */
function safeDecode(part: string): string | null {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

/** History: `changeRows` with the query values `limit`, `before` and `cardId`, and the cursor of the next page. */
function changes(request: Request, context: ParityContext): Response {
  const url = new URL(request.url);
  const limit = intParam(url, "limit", PAGE_DEFAULT, PAGE_MAX);
  const before = intParam(url, "before", null, Number.MAX_SAFE_INTEGER);
  if (limit === "bad" || limit === null || before === "bad")
    return error(400, "invalid", `limit is 1 to ${PAGE_MAX}; before is a change id.`);
  const cardId = url.searchParams.get("cardId");
  // A quiet card would else cost a look into every change. The page then ends early, and `next` goes on from there.
  const [newest] = context.sql
    .exec<{ id: number }>("SELECT id FROM changes ORDER BY id DESC LIMIT 1")
    .toArray();
  const after = cardId === null ? 0 : Math.min(before ?? Infinity, (newest?.id ?? 0) + 1) - HISTORY_LOOKS;
  const rows = changeRows(context.sql, shownGraph(context.graph, context.viewer, context.now), {
    before,
    after,
    cardId,
    limit,
    text: (text) => shownText(context.graph, text, context.viewer, context.now),
  });
  const last = rows.at(-1);
  const older =
    after > 0 && context.sql.exec("SELECT 1 FROM changes WHERE id < ? LIMIT 1", after).toArray().length > 0;
  return Response.json({
    changes: rows,
    next: rows.length === limit && last !== undefined ? last.id : older ? String(after) : null,
  });
}

/**
 * The newest changes first, before the change id `before`, touching the card `cardId` (both optional), and none before
 * the id `after`. A change that writes neither the ID of the card nor a Wire is left out without a look into it. Known limit: a
 * Wire that a later change deleted no longer tells its target, so the card filter misses the change that created it.
 * Revisit when a patch entry records the target of a created Wire.
 */
export function changeRows(
  sql: SqlStorage,
  graph: Graph,
  filter: {
    readonly before: number | null;
    readonly after?: number;
    readonly cardId: string | null;
    readonly limit: number;
    readonly text: (text: string) => string;
  },
) {
  const { before, after = 0, cardId, limit } = filter;
  const rows = sql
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
       WHERE c.id < ? AND c.id >= ?
         AND (? IS NULL OR (instr(c.patch, ?) > 0 OR instr(c.patch, '"wires"') > 0) AND EXISTS (
           SELECT 1 FROM json_each(c.patch) e
           WHERE (json_extract(e.value, '$.table') = 'cards' AND json_extract(e.value, '$.id') = ?)
              OR (json_extract(e.value, '$.table') = 'wires'
                  AND (json_extract(e.value, '$.before.targetId') = ?
                       OR EXISTS (SELECT 1 FROM wires w WHERE w.id = json_extract(e.value, '$.id') AND w.target_id = ?)))))
       ORDER BY c.id DESC LIMIT ?`,
      before ?? Number.MAX_SAFE_INTEGER,
      after,
      cardId,
      JSON.stringify(cardId),
      cardId,
      cardId,
      cardId,
      limit,
    )
    .toArray();
  return rows.map((row) => ({
    id: String(row.id),
    at: row.at,
    member: row.member,
    memberName: goneApp(sql, graph, row.member) ?? NO_MEMBERS.get(row.member) ?? nameOf(graph, row.member),
    summary: filter.text(row.summary),
    undoes: row.undoes === null ? null : String(row.undoes),
    undoneBy: row.undone_by === null ? null : String(row.undone_by),
  }));
}

// ── Jobs ────────────────────────────────────────────────────────────────────

/** The newest jobs that the viewer sees (`showsJob`). */
function jobs(request: Request, context: ParityContext): Response {
  const url = new URL(request.url);
  const limit = intParam(url, "limit", PAGE_DEFAULT, PAGE_MAX);
  if (limit === "bad" || limit === null) return error(400, "invalid", `limit is 1 to ${PAGE_MAX}.`);
  const cardId = url.searchParams.get("cardId");
  const ids = context.sql
    .exec<{ id: string }>(
      // "or no card is asked for" in the query itself would keep SQLite from the index of the card.
      `SELECT id FROM jobs WHERE ${SHOWN_JOB} ${cardId === null ? "" : "AND card_id = ?"}
       ORDER BY created_at DESC, id LIMIT ?`,
      ...shownJobArgs(jobReader(context.graph, context.viewer, context.now)),
      ...(cardId === null ? [] : [cardId]),
      limit,
    )
    .toArray();
  const { sql, graph, viewer, now } = context;
  const shown = shownGraph(graph, viewer, now);
  const gone = goneNames(sql, graph, viewer, now, holdsTopRoom(graph, viewer, "change.read", now));
  const shownJob = jobsFor(graph, viewer, now);
  return Response.json({
    jobs: ids.flatMap(({ id }) => {
      const job = store.getJob(context.sql, id);
      return job === null
        ? []
        : [
            {
              ...shownJob(job),
              callerName: shown.members.get(job.caller as MemberId)?.name ?? gone(job.caller),
            },
          ];
    }),
  });
}

const RUN_PREFIX = "/api/jobs/run/";
/** Where the link of a check goes (events/commit-check): the card of a run, and the Job of its newest attempt. */
function runOf(run: string, context: ParityContext): Response {
  const [found] = context.sql
    .exec<{ card: string; job: string | null }>(
      `SELECT json_extract(d.event, '$.subject') AS card, j.id AS job
       FROM deliveries d LEFT JOIN jobs j ON j.id = d.id || '_' || d.attempt WHERE d.id = ?`,
      run,
    )
    .toArray();
  return found === undefined || !reachableCards(context).some(({ id }) => id === found.card)
    ? error(404, "not-found", "There is no such run, or you may not see it. kitshn keeps a run for a week.")
    : Response.json({ cardId: found.card, jobId: found.job });
}

// ── Notifications ───────────────────────────────────────────────────────────

const NOTIFICATION_KINDS = ["ask", "job", "machine"] as const;
type NotificationKind = (typeof NOTIFICATION_KINDS)[number];
const isNotificationKind = (kind: string): kind is NotificationKind =>
  (NOTIFICATION_KINDS as readonly string[]).includes(kind);
/** Epoch ms of the end of a snooze, or `forever` for a mute. */
const MuteUntil = Schema.Union([Schema.Int, Schema.Literal("forever")]);
type MuteUntil = typeof MuteUntil.Type;
/**
 * The mutes of one viewer (`notify_mutes:<viewer>`): the bell kinds (`ask`, `job`, `machine`) and Health issue kinds,
 * for every card (`<kind>`) or one card (`<kind>@<cardId>`, `issueMuteKey`). Muting an issue hides it from the viewer
 * and stops its push; it never changes what anyone may do.
 */
type Mutes = Readonly<Record<string, MuteUntil>>;
const StoredMutes = Schema.Record(Schema.String, MuteUntil);
/** The most mutes of one viewer, so one viewer cannot grow the row without bound. */
export const MUTES_MAX = 200;
const MuteInput = Schema.Struct({
  kind: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(81)),
  /** One card only, for an issue kind. Absent or null: every card. */
  cardId: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))),
  ),
  /** null ends the mute or snooze. */
  until: Schema.NullOr(MuteUntil),
});

/** An issue kind that a viewer may mute: a built-in Health kind or a namespaced plugin kind (`<plugin>.<kind>`). */
const isIssueKind = (kind: string) =>
  ISSUE_KIND_PATTERN.test(kind) &&
  ((BUILT_IN_ISSUE_KINDS as readonly string[]).includes(kind) || kind.includes("."));

/** Whether a stored key is one that this Worker reads: a bell kind, or an issue kind with an optional card. */
const isMuteKey = (key: string) => {
  if (isNotificationKind(key)) return true;
  const parsed = parseIssueMuteKey(key);
  return parsed !== null && isIssueKind(parsed.kind);
};

/** A failed job shows for this long. */
const JOB_FAILURE_SHOWN_MS = 7 * DAY;

const mutesKey = (viewer: MemberId) => `notify_mutes:${viewer}` as const;

/** Raw decoded mutes (including keys a newer Worker wrote so a rollback write never drops them). */
function readRawMutes(sql: SqlStorage, viewer: MemberId): Mutes {
  const raw = store.getMeta(sql, mutesKey(viewer));
  if (raw === null) return {};
  return Schema.decodeUnknownSync(Schema.fromJsonString(StoredMutes))(raw);
}

/**
 * The stored mutes of a viewer. A row that does not decode throws, so a bad row never reads as "nothing muted". A key
 * that this Worker does not know is left out on read (a newer Worker may have written it).
 */
function readMutes(sql: SqlStorage, viewer: MemberId): Mutes {
  return Object.fromEntries(Object.entries(readRawMutes(sql, viewer)).filter(([key]) => isMuteKey(key)));
}

/** The mutes that still hold at `now`: a snooze that ended reads as no mute, without a write. */
const activeMutes = (mutes: Mutes, now: number): Mutes =>
  Object.fromEntries(Object.entries(mutes).filter(([, until]) => until === "forever" || until > now));

/** The mutes of a viewer that hold at `now`: one source for the bell, Health and every push. */
export const viewerMutes = (sql: SqlStorage, viewer: MemberId, now: number): Mutes =>
  activeMutes(readMutes(sql, viewer), now);

/** Whether the viewer muted the issue `kind` on every card or on `cardId` (`isIssueMuted` of `@kitshn/core`). */
export const isViewerIssueMuted = (
  sql: SqlStorage,
  viewer: MemberId,
  kind: string,
  cardId: string | null,
  now: number,
): boolean => isIssueMuted(viewerMutes(sql, viewer, now), kind, cardId, now);

/** The name of the card or Room of a request, or null when it is gone or `viewer` does not see it. */
function askTargetName(graph: Graph, ask: store.Ask, viewer: MemberId, now: number): string | null {
  const target = askTarget(decodeSpec(ask.spec));
  if (target === undefined) return null;
  const card = target.targetKind === "card" ? graph.cards.get(target.targetId) : undefined;
  const room = target.targetKind === "room" ? graph.rooms.get(target.targetId) : undefined;
  if ((card === undefined && room === undefined) || !seesTarget(graph, viewer, target, now)) return null;
  const name = card ? cardTitle(card) : `Room ${room!.name}`;
  // A caller can write the name, so it cannot start a line of its own or turn the text around.
  return name.replace(/[\p{Bidi_Control}\p{Cc}]/gu, " ");
}

/**
 * What a request wants, in words: `agent-7 wants to deploy shop`. `name` is null for an approver who does not see the
 * card or Room that they answer for.
 */
function askTitle(graph: Graph, ask: store.Ask, name: string | null): string {
  const spec = decodeSpec(ask.spec);
  const target = askTarget(spec);
  const kind = target?.targetKind ?? "card";
  const [first] = spec.requirements;
  const part = first && target && targetKey(first) !== targetKey(target);
  return `${nameOf(graph, ask.caller)} wants to ${wantWords(spec.op, { kind, part })} ${name ?? (kind === "card" ? "a card" : "a Room")}`;
}
const offlineTitle = (place: Card) => `${cardTitle(place)} is offline`;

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
  const shown = shownGraph(graph, viewer, now);
  const failed = sql
    .exec<{ id: string }>(
      `SELECT id FROM jobs WHERE state = 'failed' AND created_at > ? AND ${SHOWN_JOB}
       ORDER BY created_at DESC LIMIT ?`,
      now - JOB_FAILURE_SHOWN_MS,
      ...shownJobArgs(jobReader(graph, viewer, now)),
      PAGE_DEFAULT,
    )
    .toArray()
    .flatMap(({ id }) => store.getJob(sql, id) ?? []);
  const events: NotificationEvent[] = [
    ...reach
      .filter((card) => isMachineCard(card) && !context.machineStatus(card.id).online)
      .map((card): NotificationEvent => ({
        kind: "machine",
        id: `machine:${card.id}`,
        at: null,
        title: offlineTitle(card),
        placeId: card.id,
        muted: muted("machine"),
      })),
    ...answerableAsks(sql, graph, viewer, now).map((ask): NotificationEvent => ({
      kind: "ask",
      id: `ask:${ask.id}`,
      at: ask.createdAt,
      title: askTitle(shown, ask, askTargetName(graph, ask, viewer, now)),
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
  return Response.json({ events, mutes, quietHours: quietHours(sql, viewer) });
}

async function mute(request: Request, context: ParityContext): Promise<Response> {
  const input = await readBody(request, MuteInput);
  const usage =
    'Send { kind: "ask" | "job" | "machine" | <issue kind>, cardId?: <card id of an issue kind>, until: <epoch ms> | "forever" | null }.';
  if (Option.isNone(input)) return error(400, "invalid", usage);
  const { kind, until } = input.value;
  const cardId = input.value.cardId ?? null;
  let key: string;
  if (isNotificationKind(kind)) {
    if (cardId !== null) return error(400, "invalid", `${kind} mutes on every card, never on one card.`);
    key = kind;
  } else {
    key = issueMuteKey(kind, cardId);
    if (!isIssueKind(kind) || parseIssueMuteKey(key) === null) return error(400, "invalid", usage);
  }
  if (typeof until === "number" && until <= context.now)
    return error(400, "invalid", "A snooze ends in the future.");
  // Preserve unknown future keys on write so a rollback never erases a newer Worker's mutes.
  const { [key]: _old, ...rest } = activeMutes(readRawMutes(context.sql, context.viewer), context.now);
  const storedMutes: Mutes = until === null ? rest : { ...rest, [key]: until };
  if (Object.keys(storedMutes).length > MUTES_MAX)
    return error(400, "invalid", `A member mutes at most ${MUTES_MAX} kinds. Unmute one first.`);
  store.putMeta(context.sql, mutesKey(context.viewer), JSON.stringify(storedMutes));
  const mutes = Object.fromEntries(Object.entries(storedMutes).filter(([k]) => isMuteKey(k)));
  return ok({ mutes });
}

const QuietInput = Schema.Struct({ hours: Schema.Literals(QUIET_HOURS) });
/** After how long the same thing rings this person again (`notifications/quiet`). */
async function quiet(request: Request, { sql, viewer, now }: ParityContext): Promise<Response> {
  const input = await readBody(request, QuietInput);
  if (Option.isNone(input))
    return error(400, "invalid", `Send { hours: ${QUIET_HOURS.join(" | ")} }. 0 rings each time.`);
  const state = new Quiet(sql, now);
  state.setHours(viewer, input.value.hours);
  state.save();
  return ok({ quietHours: input.value.hours });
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
  /** The push service did not take the last message. */
  failed: Schema.optionalKey(Schema.Boolean),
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
  return blob === null ? [] : decodeDevices(blob);
}
const decodeDevices = (blob: ArrayBuffer) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(PushDevices))(new TextDecoder().decode(blob));

export function writeDevices(sql: SqlStorage, viewer: string, devices: readonly PushDevice[]): void {
  if (devices.length === 0) store.deletePluginKv(sql, PUSH_KIND, viewer);
  else
    store.putPluginKv(sql, PUSH_KIND, viewer, encoder.encode(JSON.stringify(devices)).buffer as ArrayBuffer);
}

export const hex = (bytes: Uint8Array) =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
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
  return base64url(new Uint8Array([4, ...unbase64url(x), ...unbase64url(y)]));
}

const deviceView = ({ id, endpoint, label, createdAt }: PushDevice) => ({ id, endpoint, label, createdAt });

/**
 * The stored VAPID private key. A fresh install has none, so the first read makes one (K-1907). An existing key is
 * never replaced: the subscriptions of every browser depend on it.
 */
async function ensureVapidJwk(sql: SqlStorage): Promise<string> {
  const stored = store.getMeta(sql, VAPID_META_KEY);
  if (stored !== null) return stored;
  // A request that runs during the await can store a key first; `putMetaIfAbsent` then keeps that key.
  return store.putMetaIfAbsent(sql, VAPID_META_KEY, await generateVapidJwk());
}

async function pushDevices(context: ParityContext): Promise<Response> {
  return Response.json({
    vapidPublicKey: vapidPublicKey(await ensureVapidJwk(context.sql)),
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

/** One device of one member that hears of an event. */
export interface PushDeviceTarget {
  readonly viewer: MemberId;
  readonly device: PushDevice;
}

/**
 * The people who have a push device. The device row of a member that left the map, or that is no person, hears nothing.
 * `works`: only those with a device that got the last message.
 */
const deviceOwners = (sql: SqlStorage, graph: Graph, works = false): MemberId[] =>
  sql
    .exec<{ scope_key: string; blob: ArrayBuffer }>(
      "SELECT scope_key, blob FROM plugin_kv WHERE plugin_kind = ?",
      PUSH_KIND,
    )
    .toArray()
    .filter(({ blob }) => !works || decodeDevices(blob).some(({ failed }) => !failed))
    .map((row) => row.scope_key as MemberId)
    .filter((viewer) => canReadState(graph, viewer));

/** The devices of these Members (an Active Site `notify`), with no mute check: the site names them. */
export function devicesOf(sql: SqlStorage, viewers: readonly MemberId[]): PushDeviceTarget[] {
  return [...new Set(viewers)].flatMap((viewer) =>
    readDevices(sql, viewer).map((device) => ({ viewer, device })),
  );
}

/**
 * The devices that hear of a new Ask: those of each leaf that can answer it (the rule of `answerableAsks`) and that did
 * not mute or snooze Asks.
 */
function askPushTargets(sql: SqlStorage, graph: Graph, ask: store.Ask, now: number): PushDeviceTarget[] {
  return askedAudience(graph, ask, now)
    .filter((viewer) => viewer !== ask.caller)
    .filter((viewer) => activeMutes(readMutes(sql, viewer), now).ask === undefined)
    .flatMap((viewer) => readDevices(sql, viewer).map((device) => ({ viewer, device })));
}

/** A push message holds at most 3993 bytes (push.ts); a UTF-16 unit is at most 3 bytes, so these limits keep it under. */
const PUSH_TITLE_MAX = 200;
const PUSH_BODY_MAX = 900;
const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** The exact call and the intent in an Ask push show only their start: a tap shows all of both. */
const PUSH_CALL_MAX = 200;
const PUSH_INTENT_MAX = 80;

/**
 * The pushes of a new Ask, in the shape that `packages/ui/public/sw.js` shows: one with the name of its card or Room for
 * the approvers who see it, and one without for the others. The title says what the caller wants. The body leads with
 * the trusted text of the call; the intent of the caller comes after it, cut short, so a long intent cannot push the
 * real call off a lock screen. A tap opens `path`, the Approval UI of the Ask, which shows the whole intent apart from
 * the call.
 */
export function askPushes(sql: SqlStorage, graph: Graph, ask: store.Ask, now: number): PushBatch[] {
  const spec = decodeSpec(ask.spec);
  const id = `ask:${ask.id}`;
  const said = (viewer: MemberId) => {
    const told = typedFor(graph, ask, spec, viewer, now)({ text: spec.text, intent: spec.intent });
    const call = clip(told.text, PUSH_CALL_MAX);
    const title = askTitle(shownGraph(graph, viewer, now), ask, askTargetName(graph, ask, viewer, now));
    const body = told.intent === null ? call : `${call}\nThey say: ${clip(told.intent, PUSH_INTENT_MAX)}`;
    return { title: clip(title, PUSH_TITLE_MAX), body: clip(body, PUSH_BODY_MAX) };
  };
  const alike = Map.groupBy(askPushTargets(sql, graph, ask, now), ({ viewer }) =>
    JSON.stringify(said(viewer)),
  );
  return [...alike.values()].map((targets) => ({
    targets,
    message: {
      id,
      // A newer request for the same app takes the place of the older one, also on a phone.
      tag: spec.app === undefined ? id : `ask:${spec.app}`,
      ...said(targets[0]!.viewer),
      path: `/ask/${encodeURIComponent(ask.id)}`,
    },
  }));
}

/**
 * The devices that hear of a failed job or an offline machine: those of each person who did not mute or snooze `kind`
 * and for whom `sees` holds on the cards that they reach in `graph` (`pushGraph`). Only a member with a device row is
 * checked, so a map with no devices costs one read.
 */
function reachPushTargets(
  sql: SqlStorage,
  graph: Graph,
  kind: "job" | "machine",
  now: number,
  sees: (reach: ReadonlySet<string>, viewer: MemberId) => boolean,
): PushDeviceTarget[] {
  return deviceOwners(sql, graph)
    .filter(
      (viewer) =>
        activeMutes(readMutes(sql, viewer), now)[kind] === undefined &&
        sees(new Set(reachableCards({ graph, viewer, now }).map((card) => card.id)), viewer),
    )
    .flatMap((viewer) => readDevices(sql, viewer).map((device) => ({ viewer, device })));
}

/** One push message, in the shape that `packages/ui/public/sw.js` shows, and the devices that get it. */
export interface PushBatch {
  readonly targets: readonly PushDeviceTarget[];
  readonly message: {
    readonly id: string;
    readonly tag: string;
    readonly title: string;
    readonly body: string;
    readonly path: string;
    /** It rings also where the last push with this tag still shows. */
    readonly renotify?: true;
  };
}

/** Whether the run asked for a push at its end: `always` (`notify`), or `on-fail`, which `progress` keeps. */
const notifyOf = ({ notify, progress }: store.Job): "always" | "on-fail" | "never" =>
  notify === true ? "always" : isRecord(progress) && progress["notify"] === "on-fail" ? "on-fail" : "never";

/**
 * Who hears of a Job that `caller` started. An attested agent and a machine have no devices, so the person who joined
 * their machine hears of it. null: nobody recorded joined it, or no person who is still a Member did.
 */
function notifiedMember(graph: Graph, caller: MemberId): MemberId | null {
  const member = graph.members.get(caller);
  if (member?.kind !== "leaf" || member.verifier !== "place") return caller;
  // `<placeId>` of a machine, `<placeId>/<plugin>:<subject>` of an attested agent.
  const placeId = member.externalId.split("/", 1)[0] as CardId;
  const joinedBy = placeMachines(graph).get(placeId)?.joinedBy as MemberId | undefined;
  return joinedBy !== undefined && canReadState(graph, joinedBy) ? joinedBy : null;
}

/** The devices that hear of a Job that `caller` starts with `notify`: none for a member who muted Jobs. */
export function notifyTargets(
  sql: SqlStorage,
  graph: Graph,
  caller: MemberId,
  now: number,
): PushDeviceTarget[] {
  const viewer = notifiedMember(graph, caller);
  if (viewer === null || activeMutes(readMutes(sql, viewer), now).job !== undefined) return [];
  return readDevices(sql, viewer).map((device) => ({ viewer, device }));
}

/** The same failure again: this kind of Job of this card or machine, and for an Action the same one. */
export const failedThing = ({ kind, cardId, placeId, summary }: store.Job): string =>
  `failed:${kind}:${cardId ?? placeId ?? ""}${kind === "action" ? `:${summary ?? ""}` : ""}`;

/**
 * Whether this person waits for exactly this Job: they asked to hear of its end, or started it themselves. A run that a
 * schedule or an event starts repeats by itself, also when its Action says `on-fail`.
 */
export function waitsForJob(graph: Graph, job: store.Job, viewer: MemberId): boolean {
  if (jobExecution(job).origin !== "request") return false;
  if (notifyOf(job) !== "never" && notifiedMember(graph, job.caller as MemberId) === viewer) return true;
  const member = graph.members.get(viewer);
  return job.caller === viewer && member?.kind === "leaf" && member.verifier === "person";
}

/** The pushes of a failed Job. Whoever waits for exactly this one hears of it in any case. */
export function failedJobPushes(
  sql: SqlStorage,
  graph: Graph,
  job: store.Job,
  quiet: Quiet,
  now: number,
): PushBatch[] {
  const about = failedThing(job);
  return jobPushes(sql, graph, job, now).flatMap((batch) => {
    const waits = (viewer: MemberId) => waitsForJob(graph, job, viewer);
    const theirs = batch.targets.filter(({ viewer }) => waits(viewer));
    const others = { targets: batch.targets.filter(({ viewer }) => !waits(viewer)) };
    return [
      ...(theirs.length > 0 ? [{ ...batch, targets: theirs }] : []),
      ...ringing({ ...others, message: { ...batch.message, id: about, tag: about } }, now, (viewer) =>
        quiet.happened({ viewer, about, job: job.id }),
      ),
    ];
  });
}

/**
 * The newest Job that would fail in the same way, if it failed too. null: the last one went well. Of two Jobs of one
 * millisecond the later row is the newer one: an ID is random, so it says nothing about time.
 */
export function failsStill(sql: SqlStorage, jobId: string): store.Job | null {
  const job = store.getJob(sql, jobId);
  if (job === null) return null;
  const last = sql
    .exec<{ id: string }>(
      `SELECT id FROM jobs WHERE card_id IS ? AND kind = ? AND (kind <> 'action' OR summary IS ?)
       AND ended_at IS NOT NULL AND (card_id IS NOT NULL OR place_id IS ?)
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      job.cardId,
      job.kind,
      job.summary,
      job.placeId,
    )
    .toArray()[0];
  const newest = last === undefined ? job : store.getJob(sql, last.id);
  return newest !== null && FAILED_JOB_STATES.has(newest.state) ? newest : null;
}

/**
 * The pushes of a failed job, to the people who see it in `GET /api/notifications` (`showsJob`). A run that asked for a
 * push also reaches the person behind its agent (`notifiedMember`). Only a person who sees the card reads its name. The
 * message never holds the summary: it can hold daemon output, and a push shows on a lock screen (K-1907). A tap opens the map, where the bell shows the reason.
 */
export function jobPushes(sql: SqlStorage, graph: Graph, job: store.Job, now: number): PushBatch[] {
  const card = job.cardId === null ? undefined : graph.cards.get(job.cardId as CardId);
  const named = new Set<MemberId>();
  const asked = notifyOf(job) === "never" ? null : notifiedMember(graph, job.caller as MemberId);
  // As `liveAudience`: no push of a Job that the list does not show.
  const graphs = [graph, readingGraph(sql, loadGraph(sql))];
  const targets = reachPushTargets(sql, graph, "job", now, (reach, viewer) => {
    if (card !== undefined && reach.has(card.id)) named.add(viewer);
    return asked === viewer || graphs.every((each) => showsJob(each, job, viewer, now));
  });
  const id = `job:${job.id}`;
  const end = job.state === "lost" ? "got lost" : "failed";
  const batch = (title: string, to: readonly PushDeviceTarget[]): PushBatch => ({
    targets: to,
    message: { id, tag: id, title: clip(title, PUSH_TITLE_MAX), body: "", path: "/" },
  });
  return [
    ...(card === undefined
      ? []
      : [
          batch(
            `${job.kind} of ${cardTitle(card)} ${end}`,
            targets.filter(({ viewer }) => named.has(viewer)),
          ),
        ]),
    batch(
      `${job.kind} ${end}`,
      targets.filter(({ viewer }) => !named.has(viewer)),
    ),
  ].filter((each) => each.targets.length > 0);
}

/**
 * The push of a Job that ended, to `notifyTargets` of its caller, when the run asked for it (`notify`, or the Action
 * policy `on-fail` for a lost Job). A failed Job pushes through `jobPushes` already, so it gets none here. The message
 * never holds the argv or the output, only the summary of the row (the program or the Action) and how it ended. The
 * person behind an agent reads the summary and the card only when they see that card.
 */
export function jobEndPush(sql: SqlStorage, graph: Graph, job: store.Job, now: number): PushBatch | null {
  const policy = notifyOf(job);
  if (job.state === "failed" || !(policy === "always" || (policy === "on-fail" && job.state === "lost")))
    return null;
  const targets = notifyTargets(sql, graph, job.caller as MemberId, now);
  const viewer = targets[0]?.viewer;
  if (viewer === undefined) return null;
  const card = job.cardId === null ? undefined : graph.cards.get(job.cardId as CardId);
  const open = viewer === job.caller || (card !== undefined && seesCard(graph, viewer, card.id, now));
  const what = open
    ? `${job.summary ?? job.kind}${card === undefined ? "" : ` on ${cardTitle(card)}`}`
    : job.kind;
  const how =
    job.state === "succeeded"
      ? "ended"
      : job.exitCode !== null && job.exitCode !== undefined
        ? `${job.state} (exit ${job.exitCode})`
        : job.state;
  const id = `job:${job.id}`;
  return {
    targets,
    message: { id, tag: id, title: clip(`${what} ${how}`, PUSH_TITLE_MAX), body: "", path: "/" },
  };
}

/** What the viewer muted of the failing Actions of a card: Jobs, or this issue as Health mutes it. */
function failureMute(sql: SqlStorage, viewer: MemberId, cardId: CardId, now: number) {
  const mutes = viewerMutes(sql, viewer, now);
  if (mutes["job"] !== undefined || mutes[ACTION_FAILING] !== undefined) return "muted-everywhere";
  return isIssueMuted(mutes, ACTION_FAILING, cardId, now) ? "muted" : null;
}
const ACTION_FAILING = "action_failing";

/** Who would hear that an Action of the card fails (`actionFailingPush`), as `viewer` may know it. */
export function failureTells(
  sql: SqlStorage,
  graph: Graph,
  cardId: CardId,
  viewer: MemberId,
  now: number,
): FailureTells {
  const controllers = issueControllers(graph, cardId, ACTION_FAILING, now);
  const reached = deviceOwners(sql, graph, true).filter((each) => controllers.has(each));
  const mute = controllers.has(viewer) ? failureMute(sql, viewer, cardId, now) : null;
  return {
    anybody: reached.length > 0,
    you: mute ?? (reached.includes(viewer) ? "hears" : "no"),
  };
}

/**
 * The push of an Action that fails by itself (`recordHealth`), to each person who controls the card and did not mute it.
 * null: nobody hears of it, or the Action says `notify: "never"`. The tag names the Action, so a later push of it
 * replaces this one. K-1907: the message holds the titles only, never the error, the URL or any output.
 */
export function actionFailingPush(
  sql: SqlStorage,
  graph: Graph,
  card: Card,
  actionName: string,
  action: { readonly title?: unknown; readonly notify?: unknown },
  now: number,
): PushBatch | null {
  if (action.notify === "never" || !graph.cards.has(card.id)) return null;
  const controllers = issueControllers(graph, card.id, ACTION_FAILING, now);
  const targets = devicesOf(
    sql,
    deviceOwners(sql, graph).filter(
      (viewer) => controllers.has(viewer) && failureMute(sql, viewer, card.id, now) === null,
    ),
  );
  if (targets.length === 0) return null;
  const id = `action:${card.id}:${actionName}`;
  const title = `The Action ${String(action.title)} on ${cardTitle(card)} is failing`;
  return {
    targets,
    message: { id, tag: id, title: clip(title, PUSH_TITLE_MAX), body: "", path: "/" },
  };
}

/**
 * The push of a key that entered a stage of its expiry (expiry.ts), to the people who may name that key on the card
 * (`seesKey`: they list the keys or read that one) and who did not mute Jobs. K-1907: a lock screen shows the title,
 * so it names the card only, never the key. The tag holds the key, so the next stage of the same key replaces it.
 */
export function keyExpiryPush(
  sql: SqlStorage,
  graph: Graph,
  card: Card,
  key: string,
  expired: boolean,
  now: number,
): PushBatch | null {
  const targets = reachPushTargets(
    sql,
    graph,
    "job",
    now,
    (reach, viewer) => reach.has(card.id) && seesKey(graph, viewer, card.id, key, now, true),
  );
  if (targets.length === 0) return null;
  const id = `key:${card.id}:${key}`;
  const title = expired ? `A key on ${cardTitle(card)} expired` : `A key on ${cardTitle(card)} expires soon`;
  return { targets, message: { id, tag: id, title: clip(title, PUSH_TITLE_MAX), body: "", path: "/" } };
}

/** The push of a run of a repository, to each person who controls its card. */
function repoPush(
  sql: SqlStorage,
  graph: Graph,
  { deliveryId, subject, name, state }: EndedDelivery,
  now: number,
) {
  const card = graph.cards.get(subject);
  if (card === undefined) return null;
  const requirements = [{ ...cardTarget(card.id), level: "control", op: "deliveries.list" }] as const;
  const targets = reachPushTargets(
    sql,
    graph,
    "job",
    now,
    (_reach, viewer) =>
      evaluateRule(graph, { caller: viewer, passkey: true, requirements }, now).verdict === "run",
  );
  if (targets.length === 0) return null;
  const id = `delivery:${deliveryId}`;
  const title = `${name} of ${cardTitle(card)} ${state === "succeeded" ? "passed" : notChecked(sql, deliveryId) ? "was not checked" : "failed"}`;
  return { targets, message: { id, tag: id, title: clip(title, PUSH_TITLE_MAX), body: "", path: "/" } };
}

/**
 * The push of a delivery that ended, to the devices of its subscriber (`notify` of the subscription), unless the
 * subscriber muted Jobs: a delivery is the run of a handler. The message never holds the command, the input or any
 * output: the event type, how it ended, and the title of the subject card only when the subscriber sees that card. A
 * repository has no devices, so the people who control the card hear of its runs, and only when the recipe asks for it:
 * otherwise each red pull request would ring.
 */
export function deliveryPush(
  sql: SqlStorage,
  graph: Graph,
  ended: EndedDelivery,
  now: number,
): PushBatch | null {
  const { owner } = ended;
  const subscriber = graph.members.get(owner);
  if (subscriber?.kind === "leaf" && subscriber.verifier === "repo")
    return ended.asked ? repoPush(sql, graph, ended, now) : null;
  if (activeMutes(readMutes(sql, owner), now).job !== undefined) return null;
  const targets = readDevices(sql, owner).map((device) => ({ viewer: owner, device }));
  if (targets.length === 0) return null;
  const card = graph.cards.get(ended.subject);
  const on = card !== undefined && seesCard(graph, owner, card.id, now) ? ` on ${cardTitle(card)}` : "";
  const id = `delivery:${ended.deliveryId}`;
  const how =
    ended.state === "succeeded" ? "ran" : notChecked(sql, ended.deliveryId) ? "did not run" : "failed";
  return {
    targets,
    message: {
      id,
      tag: id,
      title: clip(`${ended.type} handler ${how}${on}`, PUSH_TITLE_MAX),
      body: "",
      path: "/",
    },
  };
}

/**
 * The pushes of machines that are offline, one for each person: all those that they see and that ring them now. `told`:
 * null for a machine that stays quiet for this person. A tap opens the map.
 */
export function machinePushes(
  sql: SqlStorage,
  graph: Graph,
  places: readonly Card[],
  now: number,
  told: (viewer: MemberId, placeId: CardId) => Told | null,
  still = false,
): PushBatch[] {
  const people = new Map<MemberId, { devices: PushDeviceTarget[]; seen: Card[] }>();
  for (const place of places)
    for (const target of reachPushTargets(sql, graph, "machine", now, (reach) => reach.has(place.id))) {
      const person = people.get(target.viewer) ?? { devices: [], seen: [] };
      if (!person.devices.some(({ device }) => device.id === target.device.id)) person.devices.push(target);
      if (person.seen.at(-1) !== place) person.seen.push(place);
      people.set(target.viewer, person);
    }
  const offline = still ? "still offline" : "offline";
  return [...people].flatMap(([viewer, { devices, seen }]) => {
    const ring = seen.flatMap((place) => {
      const said = told(viewer, place.id);
      return said === null ? [] : [{ place, times: timesSaid(said, now) }];
    });
    const [first] = ring;
    if (first === undefined) return [];
    const [id, title, body] =
      ring.length === 1
        ? [`machine:${first.place.id}`, `${cardTitle(first.place)} is ${offline}`, first.times]
        : [
            "machines",
            `${ring.length} machines are ${offline}`,
            ring.map(({ place, times }) => cardTitle(place) + (times === "" ? "" : ` (${times})`)).join(", "),
          ];
    const message = { id, tag: id, title: clip(title, PUSH_TITLE_MAX), body: clip(body, PUSH_BODY_MAX) };
    return [{ targets: devices, message: { ...message, path: "/", renotify: true as const } }];
  });
}

// ── Card issues (K-1907) ────────────────────────────────────────────────────

/**
 * The push of a card issue, in the shape that `packages/ui/public/sw.js` shows. K-1907: a lock screen shows it, so it
 * names the card only, never the detail of the error. The tag names the card
 * and the kind, so a newer push of the same issue replaces the older one on a device.
 */
export function issuePushPayload(
  cardId: string,
  cardTitle: string,
  issue: Pick<CardIssue, "kind">,
): PushBatch["message"] {
  const tag = `issue:${cardId}:${issue.kind}`;
  const title = `An issue on ${cardTitle} needs attention`;
  return { id: tag, tag, title: clip(title, PUSH_TITLE_MAX), body: "", path: "/" };
}

/**
 * The people who hold `control` on the card for the issue, with no Ask: they can act on it. A Wire with `<plugin>.*`
 * covers the kinds of that plugin. A passkey Wire counts, as a push only tells.
 */
function issueControllers(graph: Graph, cardId: CardId, kind: string, now: number): ReadonlySet<MemberId> {
  return new Set(
    effectiveAudience(graph, cardTarget(cardId), now)
      .grants.filter(
        (grant) =>
          grant.level === "control" &&
          grant.asks === null &&
          (grant.ops === null || grant.ops.some((pattern) => opPatternCovers(pattern, kind))),
      )
      .map((grant) => grant.leafId),
  );
}

/**
 * The push of one new issue of a card: to the devices of each person who holds `control` on the card for it and who did
 * not mute its kind, on every card or on this one (`notify_mutes`). null when no device hears of it.
 */
export function cardIssuePush(
  sql: SqlStorage,
  graph: Graph,
  cardId: CardId,
  issue: CardIssue,
  now: number,
): PushBatch | null {
  const card = graph.cards.get(cardId);
  // A disk fills over days, so Health is enough and no phone rings.
  if (card === undefined || issue.kind === "machine_disk") return null;
  const controllers = issueControllers(graph, cardId, issue.kind, now);
  const targets = deviceOwners(sql, graph)
    .filter((viewer) => controllers.has(viewer) && !isViewerIssueMuted(sql, viewer, issue.kind, cardId, now))
    .flatMap((viewer) => readDevices(sql, viewer).map((device) => ({ viewer, device })));
  return targets.length === 0 ? null : { targets, message: issuePushPayload(cardId, cardTitle(card), issue) };
}

/** How the Durable Object sends one batch (`deliverPush`): `event` becomes the topic of the push. */
export type SendPushBatch = (
  batch: PushBatch,
  options: { readonly urgency: "normal" | "high"; readonly event: string },
) => Promise<unknown>;

/** The most devices that hear of one report of issues (K-406). */
export const MAX_ISSUE_PUSH_TARGETS = 40;

const issueRank = ({ severity }: Pick<CardIssue, "severity">) => (severity === "critical" ? 1 : 0);
/**
 * The pushes of the issues that show for the first time (`added` of `recordCardIssue` or `syncCardIssues`), to those whom
 * they ring now. One that becomes critical rings at once. A muted issue pushes to no one who muted it.
 */
export function issuePushes(
  sql: SqlStorage,
  graph: Graph,
  entries: readonly { readonly cardId: CardId; readonly added: readonly CardIssue[] }[],
  quiet: Quiet,
  now: number,
): { readonly batch: PushBatch; readonly urgency: "normal" | "high" }[] {
  let left = MAX_ISSUE_PUSH_TARGETS;
  return entries.flatMap(({ cardId, added }) =>
    added.flatMap((issue) => {
      const batch = left > 0 ? cardIssuePush(sql, graph, cardId, issue, now) : null;
      if (batch === null) return [];
      const about = batch.message.tag;
      const again = clip(`An issue on ${cardTitle(graph.cards.get(cardId)!)} is back`, PUSH_TITLE_MAX);
      const rings = ringing(
        { ...batch, targets: batch.targets.slice(0, left) },
        now,
        (viewer) => quiet.happened({ viewer, about }, issueRank(issue)),
        again,
      );
      left -= rings.reduce((sum, { targets }) => sum + targets.length, 0);
      return rings.map((ring) => ({
        batch: ring,
        urgency: issueRank(issue) > 0 ? ("high" as const) : ("normal" as const),
      }));
    }),
  );
}

/**
 * The reminders of what is still bad at the end of its quiet time, one for each person and thing. What is good again
 * rings nobody. `offline`: whether the machine is offline now.
 */
export function reminders(
  sql: SqlStorage,
  graph: Graph,
  quiet: Quiet,
  now: number,
  offline: (placeId: CardId) => boolean,
): PushBatch[] {
  const ended = quiet.ended();
  const heard = new Set<Thing>();
  const told = (thing: Thing | undefined) => {
    if (thing === undefined) return null;
    heard.add(thing);
    return quiet.still(thing);
  };
  const machines = ended.filter(({ about }) => about.startsWith("machine:"));
  const places = [...new Set(machines.map(({ about }) => about.slice("machine:".length) as CardId))].flatMap(
    (id) => {
      const place = graph.cards.get(id);
      return place !== undefined && isPlaceCard(place) && offline(id) ? [place] : [];
    },
  );
  const rings = machinePushes(
    sql,
    graph,
    places,
    now,
    (viewer, id) => told(machines.find((each) => each.viewer === viewer && each.about === `machine:${id}`)),
    true,
  );
  for (const thing of ended) {
    const { viewer, about, job } = thing;
    const [batch, title] = stillBad(sql, graph, about, job, viewer, now) ?? [];
    if (batch === undefined || title === undefined) continue;
    const mine = { ...batch, targets: batch.targets.filter((target) => target.viewer === viewer) };
    const message = { ...mine.message, title: clip(title, PUSH_TITLE_MAX) };
    rings.push(...ringing({ ...mine, message }, now, () => told(thing)));
  }
  for (const thing of ended) if (!heard.has(thing)) quiet.good(thing);
  return rings;
}

/** The push of a thing that is still bad, with what its reminder says. Machines have their own. */
function stillBad(
  sql: SqlStorage,
  graph: Graph,
  about: string,
  jobId: string | undefined,
  viewer: MemberId,
  now: number,
): readonly [PushBatch, string] | null {
  const last = about.lastIndexOf(":");
  const name = about.slice(last + 1);
  const cardOf = (type: string) => graph.cards.get(about.slice(type.length, last) as CardId);
  if (jobId !== undefined) {
    const job = failsStill(sql, jobId);
    const batch =
      job && jobPushes(sql, graph, job, now).find(({ targets }) => targets.some((t) => t.viewer === viewer));
    return batch ? [batch, batch.message.title.replace(/ (failed|got lost)$/, " still fails")] : null;
  }
  if (about.startsWith("issue:")) {
    const card = cardOf("issue:");
    const issue =
      card && cardIssuesOf(sql, graph, [card], () => false)[card.id]?.find(({ kind }) => kind === name);
    const batch = card && issue ? cardIssuePush(sql, graph, card.id, issue, now) : null;
    return batch && card ? [batch, `An issue on ${cardTitle(card)} is still there`] : null;
  }
  if (about.startsWith("action:")) {
    const card = cardOf("action:");
    const action = card && capabilityConfig(card, "actions")?.[name];
    // A command told of its first failure already, before it counts as failing.
    const bad = isRecord(action) && action["kind"] !== "http" ? "consecutive_failures > 0" : "FALSE";
    const failing =
      card &&
      sql
        .exec(
          `SELECT 1 FROM action_schedules
           WHERE card_id = ? AND action_name = ? AND (last_status = 'failing' OR ${bad})`,
          card.id,
          name,
        )
        .toArray().length > 0;
    const batch =
      card && failing && isRecord(action) ? actionFailingPush(sql, graph, card, name, action, now) : null;
    return batch ? [batch, batch.message.title.replace(/ is failing$/, " still fails")] : null;
  }
  return null;
}

/**
 * The devices of the owners for a kitshn-wide issue such as a free-plan usage alert: each person who reads the System
 * diagnostics (control on the top Room, as `GET /api/diagnostics`) and who did not ignore `kind` on every card, nor on
 * `cardId` when the issue names a card (a usage anomaly of one card).
 */
export function ownerIssueTargets(
  sql: SqlStorage,
  graph: Graph,
  kind: string,
  now: number,
  cardId: string | null = null,
): PushDeviceTarget[] {
  return deviceOwners(sql, graph)
    .filter(
      (viewer) =>
        holdsTopRoom(graph, viewer, "diagnostics.read", now) &&
        !isViewerIssueMuted(sql, viewer, kind, cardId, now),
    )
    .flatMap((viewer) => readDevices(sql, viewer).map((device) => ({ viewer, device })));
}

/**
 * What an owner did that every owner must hear of, such as a look at the recovery key. No mute applies: this push is how
 * somebody notices that another person used their login.
 */
export function ownersPush(
  sql: SqlStorage,
  graph: Graph,
  memberId: MemberId,
  did: string,
  now: number,
): PushBatch {
  // With every stored Wire: an owner whose Wire asks for more than a passkey must hear of it too.
  const top = checkK105(reviewGraph(graph), now);
  const id = `owner:${crypto.randomUUID()}`;
  return {
    targets: devicesOf(sql, top.ok ? top.owners : []),
    message: {
      id,
      tag: id,
      title: clip(`${nameOf(graph, memberId)} ${did}`, PUSH_TITLE_MAX),
      body: "If none of you did this, choose Sign out everywhere in Settings.",
      path: "/",
    },
  };
}

// ── Offline episodes of machines ────────────────────────────────────────────

/**
 * A machine pushes "offline" only when it stays offline for this long, so a daemon that restarts or connects again
 * pushes nothing (as K-1910 did in kitshn 2).
 */
export const MACHINE_OFFLINE_GRACE_MS = 15 * 60 * 1000;
/** The `meta` key of the places whose daemon disconnected and that wait for the end of the grace time. */
export const OFFLINE_SINCE_KEY = "machine_offline_since";
/** The time of the last disconnect of each waiting place. */
const OfflineSince = Schema.Record(Schema.String, Schema.Int);

/** A row that does not decode throws, so a bad row never reads as "no machine waits". */
function readOfflineSince(sql: SqlStorage): Readonly<Record<string, number>> {
  const raw = store.getMeta(sql, OFFLINE_SINCE_KEY);
  return raw === null ? {} : Schema.decodeUnknownSync(Schema.fromJsonString(OfflineSince))(raw);
}

/**
 * The daemon of a place disconnected at `now`. A later disconnect of the same place starts the grace time again, so it
 * always counts from the last time that the machine was online.
 */
export function noteMachineOffline(sql: SqlStorage, placeId: CardId, now: number): void {
  store.putMeta(sql, OFFLINE_SINCE_KEY, JSON.stringify({ ...readOfflineSince(sql), [placeId]: now }));
}

/** So long the first machine waits for others that went offline right after it, so that they make one push. */
export const OFFLINE_TOGETHER_MS = 3 * 60 * 1000;

/** When the first waiting place, and those that went right after it, end their grace time; null when none waits. */
export function nextOfflineDue(sql: SqlStorage): number | null {
  const times = Object.values(readOfflineSince(sql));
  if (times.length === 0) return null;
  const together = Math.min(...times) + OFFLINE_TOGETHER_MS;
  return Math.max(...times.filter((since) => since <= together)) + MACHINE_OFFLINE_GRACE_MS;
}

/**
 * Takes the places whose grace time ended at `now` out of the waiting list. A place leaves the list before its push,
 * so one episode pushes at most once, also when the push fails.
 */
export function takeOfflineDue(sql: SqlStorage, now: number): CardId[] {
  const next = nextOfflineDue(sql);
  if (next === null || now < next) return [];
  const waiting = Object.entries(readOfflineSince(sql));
  const ended = ([, since]: readonly [string, number]) => since + MACHINE_OFFLINE_GRACE_MS <= now;
  store.putMeta(
    sql,
    OFFLINE_SINCE_KEY,
    JSON.stringify(Object.fromEntries(waiting.filter((each) => !ended(each)))),
  );
  return waiting.filter(ended).map(([placeId]) => placeId as CardId);
}

/** Keeps whether the push service took the last message for this device. It writes only when that changed. */
export function notePush(sql: SqlStorage, viewer: MemberId, id: string, worked: boolean): void {
  const devices = readDevices(sql, viewer);
  if (devices.some((device) => device.id === id && !device.failed !== worked))
    writeDevices(
      sql,
      viewer,
      devices.map((device) => (device.id === id ? { ...device, failed: !worked } : device)),
    );
}

/** Removes one device that the push service no longer takes (404 or 410). */
export function removePushDevice(sql: SqlStorage, viewer: MemberId, id: string): void {
  writeDevices(
    sql,
    viewer,
    readDevices(sql, viewer).filter((device) => device.id !== id),
  );
}

// ── Sign out everywhere (K-110) ─────────────────────────────────────────────

const AppliedId = Schema.Struct({ id: Schema.String.check(Schema.isMinLength(1)) });
const SIGN_OUT_LEFT_KEY = "sign_out_left";
/** So long after its first call, a sign-out goes on with what is left. Later it is one of its own. */
const SIGN_OUT_GOES_ON_MS = 10 * 60_000;
const decodeSignOutLeft = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ at: Schema.Number, ids: Schema.Array(Schema.String) })),
);

/**
 * Ends every session of every Access application that kitshn made (K-408: only `cf_objects` rows, so never another
 * application), and every content login from before now (K-1004). It writes no `cf_objects` row, so it cannot race the
 * reconciler in the alarm. One call ends 40 applications. The next one takes first what this one left, and then the
 * others again, because somebody may have signed in there since. `left` names what failed and what a call did not reach
 * of the list that it had to do. A call that goes on with that writes no other entry in History.
 */
export async function signOutAll(
  sql: SqlStorage,
  member: MemberId,
  now: number,
  /** The Cloudflare client of the reconciler; null when the reconciler is off. */
  client: CfApiClient | null,
  signedOut: () => void,
): Promise<Response> {
  // Whole seconds, as Access writes `iat`, so a login in the same second as the sign-out stays (as in v2).
  signOutEverybody(sql, now);
  // Whoever signs everything out expects no new computer after it.
  endCodes(sql, now, () => true);
  const before = Option.getOrNull(decodeSignOutLeft(store.getMeta(sql, SIGN_OUT_LEFT_KEY)));
  const goesOn = before !== null && now - before.at < SIGN_OUT_GOES_ON_MS;
  if (!goesOn)
    store.addChange(sql, {
      at: now,
      member,
      summary: "login.sign_out_all",
      patch: encodePatch([]),
      undoes: null,
      undoBlocked: "Everybody signs in again instead.",
    });
  signedOut();
  if (client === null) return ok({ revoked: [], left: [] });
  // The reconciler's apps, then the v2 apps that the importer adopted (`app:<cardId>:<host>`) and the reconciler
  // has not replaced yet. One Access app counts once.
  const rows = [
    ...store
      .cfObjectsOfKind(sql, "access_app")
      .filter((row) => row.key !== PUBLIC_OP_KEY && row.key !== MCP_OAUTH_KEY),
    ...store.cfObjectsOfKind(sql, ACCESS_KIND).filter((row) => row.key.startsWith("app:")),
  ];
  const apps = [
    ...new Map(
      rows.flatMap((row) => {
        const applied = Schema.decodeUnknownOption(AppliedId)(row.applied);
        return Option.isSome(applied)
          ? [[applied.value.id, { key: row.key, id: applied.value.id }] as const]
          : [];
      }),
    ).values(),
    // The hosts first: kitshn itself refuses an old token of a login path.
  ].sort((a, b) => Number(a.key.includes("/")) - Number(b.key.includes("/")));
  const rest = goesOn ? apps.filter(({ id }) => before.ids.includes(id)) : [];
  const owed = rest.length > 0 ? rest : apps;
  const revoked: string[] = [];
  const left: typeof apps = [];
  // K-406: one request stays under the subrequest limit; the rest is left for the next call.
  for (const [index, app] of [...owed, ...apps.filter((each) => !owed.includes(each))].entries()) {
    if (index >= CALLS_PER_RUN) {
      if (owed.includes(app)) left.push(app);
      continue;
    }
    try {
      await client.revokeSessions(app.id);
      revoked.push(app.key);
    } catch (revokeError) {
      console.error(`v3 sign-out of ${app.key} failed`, revokeError);
      left.push(app);
    }
  }
  if (left.length > 0)
    store.putMeta(
      sql,
      SIGN_OUT_LEFT_KEY,
      JSON.stringify({ at: rest.length > 0 ? before!.at : now, ids: left.map(({ id }) => id) }),
    );
  else store.deleteMeta(sql, SIGN_OUT_LEFT_KEY);
  return ok({ revoked, left: left.map(({ key }) => key) });
}

// ── Machines ────────────────────────────────────────────────────────────────

function machines(context: ParityContext): Response {
  const places = [...context.graph.cards.values()].filter((card) => isMachineCard(card));
  return Response.json({
    machines: places.map((card) => {
      const status = context.machineStatus(card.id);
      const described = describePlace(context.graph, card, status);
      return {
        id: card.id,
        name: cardTitle(card),
        roomId: card.roomId,
        online: status.online,
        version: status.version,
        os: described.os,
        sets: described.sets,
      };
    }),
  });
}

// ── Library ─────────────────────────────────────────────────────────────────

const LibraryBody = Schema.Struct({
  hostname: Schema.optionalKey(Schema.NullOr(Schema.String)),
  hostnames: Schema.optionalKey(Schema.Array(Schema.String)),
  size: Schema.optionalKey(Schema.Number),
});

/**
 * The `site` cards that the viewer reaches. Known limit: a release records no size on the card, so `size` is null
 * unless the card body has one.
 */
function library(context: ParityContext): Response {
  const items = reachableCards(context)
    .filter((card) => workloadDriver(card) === "site")
    .map((card): LibraryItem => {
      const body = Option.getOrElse(
        Schema.decodeUnknownOption(LibraryBody)(capabilityConfig(card, "workload")),
        () => ({}),
      );
      const hostname =
        "hostnames" in body && body.hostnames !== undefined
          ? (body.hostnames[0] ?? null)
          : "hostname" in body
            ? (body.hostname ?? null)
            : null;
      return {
        id: card.id,
        look: cardLook(card),
        name: cardTitle(card),
        roomId: card.roomId,
        public: everyoneViews(effectiveAudience(context.graph, cardTarget(card.id), context.now)),
        url: hostname === null ? null : `https://${hostname}`,
        size: "size" in body ? (body.size ?? null) : null,
      };
    });
  return Response.json({ items });
}
