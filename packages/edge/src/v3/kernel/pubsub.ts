// Typed events, subscriptions and deliveries in the Durable Object (docs/v3/architecture.md section 1.6). The kernel
// routes plain data: a publish writes one `deliveries` row per subscription that takes the event (none when nobody
// subscribes), and a machine leases a row, runs its handler, and ends the lease. An `op` handler leases its
// row to `place-edge`, the Worker itself, through the same claim. No paid Queue or Workflow (K-004). Every write
// carries the fencing token `attempt`, so a late heartbeat of a lost lease never revives it.
import type { Holds, RunsOn } from "./passes.ts";
import {
  BUILT_IN_EVENTS,
  DEFAULT_HANDLER_TIMEOUT_MS,
  EVENT_TYPES,
  EVENTS_RUN,
  EventRegistry,
  MAX_EVENT_DEPTH,
  MAX_SNOOZES,
  NOT_HERE_EXIT,
  NO_RECIPE_RUNTIME,
  PLACE_EDGE_ID,
  SubscriptionSpecSchema,
  capabilityConfig,
  cardTarget,
  missedFilesText,
  missesFiles,
  startsFrom,
  decodeEventPayload,
  deployingRepo,
  repoIdOf,
  eventOpName,
  isEventType,
  machinePlace,
  namesCommit,
  namesItem,
  workloadDriver,
  type Card,
  namesUpload,
  roomTarget,
  spanText,
  secretReadOp,
  valueReadOp,
  type CardId,
  type Execution,
  type ExecutionTarget,
  type DeliveryState,
  type DeliveryView,
  type Release,
  type EventEnvelope,
  type EventOpInput,
  type EventPayload,
  type EventType,
  type Graph,
  type Handler,
  type Level,
  type MemberId,
  type OfflineTrigger,
  type Requirement,
  type RoomId,
  type RunEnd,
  type SubscriptionSpec,
  type Target,
  isRecord,
  type RunsWait,
  canonicalJson,
} from "@kitshn/core";
import { evaluateRule } from "./acting.ts";
import { readOnce } from "./operation-references.ts";
import { approvedFor, countDropped, holdsNeed, type Approved } from "./standing.ts";
import {
  deliveryCause,
  deliveryExecutionId,
  jobCause,
  notStarted,
  runOfJob,
  type ExecutionCause,
} from "./events.ts";
import {
  concurrencyOf,
  deliveryTarget,
  type DeliveryTarget,
  matchesEvent,
  oneChance,
  startsNothing,
  subscriptionShapeProblems,
} from "@kitshn/core/subscription-rules";
import { activeConfigOf, uploadRulesOf } from "@kitshn/core/active-site";
import { Schema } from "effect";
import { sampleSql } from "../db/cost.ts";
import { NEWEST_FIRST, sqlList } from "../db/schema.ts";
import * as store from "../db/store.ts";
import { readAllNeed } from "../plugins/stores.ts";
import { appOfBuild, buildRuns } from "./app-rights.ts";
import { planOf } from "./cloudflare-plan.ts";
import {
  builtBy,
  commitOf,
  editsOf,
  nextRound,
  oweCheck,
  oweEdit,
  oweWorkflow,
  takeCheck,
  workflowWaits,
} from "./commit-checks.ts";
import { ownRepoId, resolveRunOn } from "./placement.ts";

/** A lease lasts 2 minutes; the daemon heartbeats on its 30 s `/connect` keepalive. */
export const LEASE_MS = 120_000;
/** GitHub Actions holds a run this long after the last look that saw it, so it survives a GitHub that is down for days. */
const WORKFLOW_LEASE_MS = 3 * 24 * 60 * 60_000;
/** How long a workflow that kitshn stops may keep its room and the release of its tag, while GitHub does not say that it ended. */
const WORKFLOW_STOP_MS = 60 * 60_000;
const leaseMs = (target: ExecutionTarget) => (target === "edge-fallback" ? WORKFLOW_LEASE_MS : LEASE_MS);
/** The machines have this long to start a run before its fallback does. */
export const FALLBACK_AFTER_MS = 5 * 60_000;
export const DEFAULT_MAX_ATTEMPTS = 4;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 60 * 60_000;
const OPEN_RUNS: ReadonlySet<DeliveryState> = new Set(["pending", "leased"]);
/** The final states that `deliveries.replay` runs again. */
const REPLAYABLE: ReadonlySet<DeliveryState> = new Set(["failed", "dead", "canceled", "dropped"]);
/** Final deliveries stay a week for `deliveries.list` and `deliveries.replay`, then the alarm deletes them. */
export const DELIVERIES_KEPT_MS = 7 * 24 * 60 * 60_000;
/** With a `key`, a claim looks past this many waiting runs of busy keys in one subscription. */
const MAX_BUSY = 100;
/** While at most this many runs are due, a claim looks only at their subscriptions. */
const DUE_READ = 4;
/** The most rows that one claim looks at. */
const MAX_LOOKED = 1000;
const PRUNE_BATCH = 500;
/** The map reads at most this many waiting runs, and says "100 or more" from there. */
export const WAITING_READ = 100;
/**
 * The rows that the event engine may write per UTC day. Cloudflare's free plan allows 100,000 rows written per day
 * for the whole account, and the rest of kitshn needs its share, so events stop at half of it. A row written is a row
 * of a table or of an index: `cursor.rowsWritten` counts both, and the engine adds up that real count (`spend`).
 */
export const EVENT_ROWS_PER_DAY = 50_000;
/** When the next day of the budget begins. */
export const budgetReset = (now: number) => (Math.floor(now / 86_400_000) + 1) * 86_400_000;
/** The same on the paid plan. A loop of events still ends, long before it costs much. */
export const EVENT_ROWS_PER_DAY_PAID = 500_000;
/**
 * What one new delivery costs before the engine can count it: the row, its key, the inbox UNIQUE index, the pending
 * index and the subscription index (5), plus the budget row in `meta`. The guard refuses a fan-out that this estimate
 * puts over the day's budget; the real count replaces the estimate after the write.
 */
export const ROWS_PER_DELIVERY = 6;
const BUDGET_PREFIX = "event_rows:";

const SpecJson = Schema.fromJsonString(SubscriptionSpecSchema);
const decodeSpec = Schema.decodeUnknownSync(SpecJson);
const encodeSpec = Schema.encodeSync(SpecJson);

export interface Subscription {
  readonly id: string;
  readonly owner: MemberId;
  readonly spec: SubscriptionSpec;
  /** The request of the people who approved what the subscriber lacks. Only kitshn writes it, into the stored spec. */
  readonly request?: string;
  readonly version: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}
/** The name of a subscription among what runs on a request (standing.ts). No Action has such a name. */
export const standingName = (id: string) => `event:${id}`;
/** The end of a run that waited, or of a commit that came, after the approvals ended. The check of the commit says it. */
export const APPROVALS_ENDED = "Its approvals ended.";
export const SUBSCRIPTION_GONE = "The subscription is gone.";
/** Every end of a build by an edit starts like this. */
export const EDITED = "The settings of this build changed";
const STARTS_AGAIN = `${EDITED}, and a new run took its place.`;
const NOT_TAKEN = `${EDITED}, and it does not take this commit any more.`;
const OTHER_KIND = `${EDITED}, and another kind of handler took its place.`;
export const OTHER_EVENT = `${EDITED}, and it waits for another event now.`;
/** A build can change its own subscription, and would start again for ever. */
const MAX_EDITS = 3;
const EDITED_TOO_OFTEN = `${EDITED} ${MAX_EDITS + 1} times while it ran, so it does not start again by itself.`;
/** Those that name nothing private, so the commit may show them. */
export const EDIT_ENDS: readonly string[] = [
  STARTS_AGAIN,
  NOT_TAKEN,
  OTHER_KIND,
  OTHER_EVENT,
  EDITED_TOO_OFTEN,
];
const SUBSCRIPTION_EDITED = "The settings of this subscription changed";
const EVENT_NOT_TAKEN = `${SUBSCRIPTION_EDITED}, and it does not take this event any more.`;
/** The open runs of the version before an edit, for `carryOver`. */
export interface Edited {
  readonly old: SubscriptionSpec | null;
  readonly runs: readonly string[];
}

type DeliveryRow = {
  id: string;
  subscription_id: string;
  event_source: string;
  event_id: string;
  event: string;
  state: DeliveryState;
  attempt: number;
  attempt_base: number;
  snoozes: number;
  place_id: string | null;
  last_place_id: string | null;
  lease_until: number | null;
  next_at: number | null;
  start_by: number | null;
  checkpoint: string | null;
  causation_id: string | null;
  depth: number;
  concurrency_key: string | null;
  error: string | null;
  subscription_version: number;
  target: ExecutionTarget;
  command_id: string | null;
  parent_execution_id: string | null;
  receipt: string | null;
  attempts: string;
  created_at: number;
  updated_at: number;
};

/** An expected refusal of the engine, with the code of the `/op` answer. */
export class EventError extends Error {
  constructor(
    readonly code: "invalid" | "refused" | "not-found" | "paused" | "budget",
    message: string,
  ) {
    super(message);
  }
}

/** Whether a machine is online now, or can do something else. The engine never leases a delivery to an offline one. */
export type IsOnline = (placeId: CardId) => boolean;

/** A delivery that ended in a state that the `notify` of its subscription pushes to the subscriber (`takeEnded`). */
export interface EndedDelivery {
  readonly deliveryId: string;
  readonly subscriptionId: string;
  readonly owner: MemberId;
  readonly type: EventType;
  readonly subject: CardId;
  readonly state: "succeeded" | "failed" | "dead";
  /** Its name in the recipe, else the event. */
  readonly name: string;
  /** The subscription says itself who hears of it (`notify`), and does not only follow the default. */
  readonly asked: boolean;
}

/** One run of an offline trigger that a machine reports (`deliveries.report`). */
export type ReportedRun = EventOpInput<"deliveries.report">["runs"][number];
export type ReportResult = "recorded" | "duplicate" | "refused";

/**
 * Whether a machine speaks only of itself: the subject of a `place.*` event is its own place card, and the payload
 * names it. `events.publish` and `deliveries.report` both check it.
 */
export const speaksOfItself = (type: EventType, subject: CardId, data: unknown, placeId: CardId) =>
  !type.startsWith("place.") ||
  (subject === placeId && (data as { readonly placeId?: string } | null)?.placeId === placeId);

export const subjectTarget = (spec: SubscriptionSpec): Target =>
  typeof spec.where.subject === "string"
    ? cardTarget(spec.where.subject as CardId)
    : roomTarget(spec.where.subject.room as RoomId);

// Trigger ids also fence reports queued by a machine on an earlier subscription version.
const triggerId = (sub: Subscription) => (sub.version === 1 ? sub.id : `${sub.id}_v${sub.version}`);
export const runsOnMachine = (handler: Handler) => handler.kind === "command" || handler.kind === "recipe";
/** Only a machine with Bun or Node takes this function. A build goes to each machine, and one without them gives it back. */
const needsRuntime = (spec: SubscriptionSpec) => spec.handler.kind === "recipe" && !oneChance(spec);

/** When a run that no machine started leaves the line: `startTimeout` counts from when it may first run. */
const startBy = (spec: SubscriptionSpec, from: number): number | null => {
  const wait = spec.startTimeout ?? (spec.fallback === undefined ? undefined : FALLBACK_AFTER_MS);
  return wait === undefined ? null : from + wait;
};

/** What a run says that no machine took. The check of its commit shows it, so it names no machine. */
const NOBODY_ONLINE = "No machine is online that can run it.";
const tookTooLong = (spec: SubscriptionSpec | undefined) =>
  `No machine took it${spec?.startTimeout === undefined ? " in time" : ` within ${spanText(spec.startTimeout).text}`}, the longest time that it may wait (startTimeout).`;
/** Whether this is one of those words. */
export const saysNobody = (error: string) =>
  error === NOBODY_ONLINE || /^No machine took it .*\(startTimeout\)\.$/.test(error);

const targetOf = (row: DeliveryRow, sub: Subscription) =>
  row.subscription_version === sub.version
    ? deliveryTarget(row.target, sub.spec, JSON.parse(row.event) as EventEnvelope)
    : null;

/** The subscriber, or a caller with `control` on the subject (for this op), manages a subscription. */
export const manages = (
  graph: Graph,
  caller: { readonly memberId: MemberId; readonly passkey: boolean },
  sub: Pick<Subscription, "owner" | "spec">,
  op: string,
  now: number,
) =>
  sub.owner === caller.memberId ||
  evaluateRule(
    graph,
    {
      caller: caller.memberId,
      passkey: caller.passkey,
      requirements: [{ ...subjectTarget(sub.spec), level: "control", op }],
    },
    now,
  ).verdict === "run";

/** What the subscriber lacks for one delivery and the data of its event: a fallback row runs in kitshn, so it needs only the event. */
export const deliveryProblem = (
  graph: Graph,
  sub: Subscription,
  row: DeliveryRow,
  now: number,
  place: CardId,
  approved: ReadonlySet<string>,
): string | null =>
  rowProblem(graph, sub, JSON.parse(row.event) as EventEnvelope, now, approved) ??
  (row.target !== "machine"
    ? eventProblem(graph, sub.owner, sub.spec, now, approved)
    : subscriberProblem(graph, sub.owner, sub.spec, now, approved, place));

/** What the subscriber lacks for the event of a run, which is older than the run. */
function rowProblem(
  graph: Graph,
  sub: Subscription,
  event: EventEnvelope,
  now: number,
  approved: ReadonlySet<string>,
): string | null {
  const card = graph.cards.get(event.subject);
  const { repo, repoId } = event.data as EventPayload<"github.tagged">;
  if (oneChance(sub.spec) && card === undefined) return `The card ${event.subject} is gone.`;
  if (missed(graph, sub, card)) return missedFilesText([event.subject]);
  if (card !== undefined && !isSubject(graph, sub.spec, card.id))
    return `${event.subject} is not in the Room of this subscription any more.`;
  // Somebody can link the card to another repository while its run waits or goes on.
  return oneChance(sub.spec) && card !== undefined && repoIdOf(card) !== repoId
    ? `${event.subject} belongs to another repository now, and this event is from ${repo}.`
    : (ownerProblem(graph, sub, repo) ?? privateProblem(graph, sub.owner, event, now, approved));
}

/**
 * Whoever said yes to the builds of a repository said it to its owner on GitHub. The number of a repository stays when
 * somebody gives it away, and its new owner decides what the code is.
 */
function ownerProblem(graph: Graph, { owner, spec }: Subscription, repo: unknown): string | null {
  const member = graph.members.get(owner);
  if (typeof repo !== "string" || member?.kind !== "leaf" || appOfBuild(graph, owner, spec) === null)
    return null;
  const [was, is] = [member.externalId, repo].map((name) => name.split("/")[0]!.toLowerCase());
  return was === is
    ? null
    : `${member.externalId} has another owner on GitHub now: ${repo}. Its builds stop. Share the app with ${repo} and deploy it from there, and it asks for them again.`;
}

/** The end of a build without its commit, for a subscriber who may not see the commits of the app (`events/unlinked-app`). */
function shownTo(graph: Graph, owner: MemberId, event: EventEnvelope, now: number): EventEnvelope {
  if (event.type !== "job.ended" || !isRecord(event.data) || event.data["sha"] === undefined) return event;
  if (repoProblem(graph, owner, { ...event, type: "github.pushed" }, now, NOT_APPROVED) === null)
    return event;
  const { sha: _sha, tag: _tag, branch: _branch, pr: _pr, ...data } = event.data;
  return { ...event, data };
}

/** What the subscriber lacks for the data of this one event: the name of a key, or an upload. Null when nothing. */
const privateProblem = (
  graph: Graph,
  owner: MemberId,
  event: EventEnvelope,
  now: number,
  approved: ReadonlySet<string>,
): string | null =>
  keyNameProblem(graph, owner, event, now) ??
  repoProblem(graph, owner, event, now, approved) ??
  (namesUpload(event.type) ? uploadProblem(graph, owner, event.subject, now, approved) : null);

/** Whoever sees an app does not see the commits of its repository, unless somebody linked it to the card for that. */
const eventLevel = (graph: Graph, type: EventType, subject: string): Level => {
  const card = graph.cards.get(subject as CardId);
  const link = card && capabilityConfig(card, "repo")?.["repoId"];
  // A link to another repository says nothing about the one that deploys the app.
  const linked = card === undefined || (link !== undefined && [null, link].includes(deployingRepo(card)));
  return type.startsWith("github.") && !linked ? "control" : BUILT_IN_EVENTS[type].level;
};
/** The same for a subscription on a Room, which says nothing about each of its cards. */
export const repoProblem = (
  graph: Graph,
  owner: MemberId,
  { type, subject }: Pick<EventEnvelope, "type" | "subject">,
  now: number,
  approved: ReadonlySet<string>,
) => {
  const level = isEventType(type) && eventLevel(graph, type, subject);
  return !level || level === BUILT_IN_EVENTS[type].level
    ? null
    : ruleProblem(graph, owner, [{ ...cardTarget(subject), level, op: eventOpName(type) }], now, approved);
};

/**
 * Whether somebody may read which commit a run of an app builds: whoever gets the pushes of that app, and whoever sees a
 * card of the repository itself. A share of an app alone says nothing about its commits (`events/unlinked-app`).
 */
export function seesCommits(
  graph: Graph,
  viewer: MemberId,
  cardId: CardId,
  repoId: string,
  now: number,
): boolean {
  const pushed = (subject: CardId) => ({ type: "github.pushed", subject }) as const;
  if (graph.cards.has(cardId) && repoProblem(graph, viewer, pushed(cardId), now, NOT_APPROVED) === null)
    return true;
  const view = { level: "view", op: eventOpName("github.pushed") } as const;
  return [...graph.cards.values()].some(
    (card) =>
      capabilityConfig(card, "repo")?.["repoId"] === repoId &&
      ruleProblem(graph, viewer, [{ ...cardTarget(card.id), ...view }], now, NOT_APPROVED) === null,
  );
}

/** The level that reads the uploads of a page now, and so its `site.uploaded`. Without uploads only `control` is left. */
const uploadLevel = (graph: Graph, cardId: CardId): Level => {
  const uploads = activeConfigOf(graph.cards.get(cardId))?.uploads;
  return uploads?.enabled === true && uploadRulesOf(uploads).read !== "control" ? "use" : "control";
};

const uploadNeed = (graph: Graph, cardId: CardId): Requirement => ({
  ...cardTarget(cardId),
  level: uploadLevel(graph, cardId),
  op: eventOpName("site.uploaded"),
});

/**
 * Why a subscriber gets no upload of this page, or null. The page itself decides, also for a subscription on its Room:
 * a Room says nothing about who reads the uploads of one page.
 */
function uploadProblem(
  graph: Graph,
  owner: MemberId,
  cardId: CardId,
  now: number,
  approved: ReadonlySet<string>,
): string | null {
  const card = graph.cards.get(cardId);
  if (activeConfigOf(card)?.uploads?.enabled !== true)
    return "The page takes no uploads. Turn on uploads in its site config first.";
  const need = uploadNeed(graph, cardId);
  const lacks = ruleProblem(graph, owner, [need], now, approved);
  return lacks !== null && need.level === "control"
    ? `Only control reads the uploads of this page. ${lacks}`
    : lacks;
}

/** A subscription on a page that can never send the event is refused at once. A Room can get such a page later. */
export const uploadSubscriptionProblem = (
  graph: Graph,
  member: MemberId,
  spec: SubscriptionSpec,
  now: number,
  approved: ReadonlySet<string>,
): string | null =>
  namesUpload(spec.on) && typeof spec.where.subject === "string"
    ? uploadProblem(graph, member, spec.where.subject as CardId, now, approved)
    : null;

/** Whether `member` may see this event in a list: it can hold the name of a key or of a visitor's file. */
export const showsEvent = (
  graph: Graph,
  member: MemberId,
  event: EventEnvelope,
  now: number,
  passkey: boolean,
): boolean =>
  // Only a newer version knows whether an unknown event names something private.
  isEventType(event.type) &&
  keyNameProblem(graph, member, event, now, passkey) === null &&
  (!namesUpload(event.type) ||
    evaluateRule(
      graph,
      { caller: member, passkey, requirements: [uploadNeed(graph, event.subject as CardId)] },
      now,
    ).verdict === "run");

/** Why a run with a file ended as `dropped`. */
export const UPLOAD_DELETED = "The upload was deleted before the handler started.";

/**
 * Why a due run waits for a machine, or null. A list says it. Nothing stores it, because a machine that comes back or
 * gets its update ends it.
 */
export function waitsForMachine(
  graph: Graph,
  sub: Subscription,
  delivery: DeliveryView,
  now: number,
  isOnline: IsOnline,
  takesRuns: IsOnline,
  approved: ReadonlySet<string>,
  updatesFirst: IsOnline = () => false,
): string | null {
  if (delivery.state !== "pending" || delivery.target !== "machine") return null;
  if (delivery.nextAt !== null && delivery.nextAt > now) return null;
  const authorized = authorizedPlaces(graph, sub.owner, sub.spec, now, approved);
  if ("problem" in authorized) return null;
  const online = authorized.places.filter(
    (place) => (delivery.placeId === null || delivery.placeId === place) && isOnline(place),
  );
  // A run that lost its machine or failed there says that instead.
  if (online.length === 0) {
    if (delivery.error !== null) return null;
    return delivery.placeId === null
      ? "It waits because every machine is offline. It starts when one is back."
      : "It waits because its machine is offline. It starts when that machine is back.";
  }
  if (online.some(takesRuns)) return null;
  return online.some(updatesFirst)
    ? "It waits until its machine has its update. That starts when the runs there end."
    : "It waits for an update: the version of kitshn on each online machine is too old. A machine updates itself.";
}

/** Why the subscriber may not learn a key name, as the delivery of an event that names one. */
const KEY_NAME_HIDDEN = "The subscriber may neither list the keys of the card nor read this key.";

/**
 * Pillar 3: an event whose payload names a key of its subject card (`namesKey`) reaches only a subscriber that may run
 * `secrets.list` on the card or read that key (`secrets.read.<KEY>` or `values.read.<KEY>`), as `shownCard` shows key
 * names. Null when it may, else why not.
 */
export function keyNameProblem(
  graph: Graph,
  owner: MemberId,
  event: Pick<EventEnvelope, "type" | "subject" | "data">,
  now: number,
  passkey = false,
): string | null {
  if (!isEventType(event.type) || BUILT_IN_EVENTS[event.type].namesKey !== true) return null;
  const key = isRecord(event.data) ? event.data["key"] : undefined;
  if (typeof key !== "string") return KEY_NAME_HIDDEN;
  return mayNameKey(graph, owner, cardTarget(event.subject), key, now, passkey) ? null : KEY_NAME_HIDDEN;
}

/** Whether `member` runs `control` ops on `target` outright that name its keys: `secrets.list`, or the read of `key`. */
function mayNameKey(
  graph: Graph,
  member: MemberId,
  target: Target,
  key: string | null,
  now: number,
  passkey = false,
) {
  const ops = key === null ? ["secrets.list"] : ["secrets.list", secretReadOp(key), valueReadOp(key)];
  return ops.some(
    (op) =>
      evaluateRule(
        graph,
        { caller: member, passkey, requirements: [{ ...target, level: "control", op }] },
        now,
      ).verdict === "run",
  );
}

/** The key that a subscription to an event that names keys (`namesKey`) matches on, or null when it matches any key. */
const matchedKey = (spec: SubscriptionSpec): string | null => {
  const key = spec.where.match?.["key"];
  return typeof key === "string" ? key : null;
};

/**
 * K-2119: why `member` may not subscribe to an event that names keys, or null. A subscriber that could never get one
 * is refused at once, not left with a subscription that stays silent: it needs `secrets.list` on the subject, or a
 * `where.match.key` that it may read there.
 */
export function keySubscriptionProblem(
  graph: Graph,
  member: MemberId,
  spec: SubscriptionSpec,
  now: number,
): string | null {
  if (BUILT_IN_EVENTS[spec.on].namesKey !== true) return null;
  const key = matchedKey(spec);
  if (mayNameKey(graph, member, subjectTarget(spec), key, now)) return null;
  return key === null
    ? `${spec.on} names keys, so it needs secrets.list on the subject, or a where.match.key that you may read.`
    : `${spec.on} names keys, so it needs secrets.list on the subject or the read of ${key}.`;
}

/**
 * K-2119: whether a subscription may be listed to `member`. A subscription to an event that names keys and matches one
 * key holds that key name, so only its subscriber, who wrote it, and a Member who may name the key see it.
 */
export function showsSubscription(
  graph: Graph,
  member: MemberId,
  sub: Subscription,
  now: number,
  passkey = false,
): boolean {
  if (sub.owner === member || BUILT_IN_EVENTS[sub.spec.on].namesKey !== true) return true;
  const key = matchedKey(sub.spec);
  return key === null || mayNameKey(graph, member, subjectTarget(sub.spec), key, now, passkey);
}

/** The value of one payload field as a key of `concurrency`, `debounce` or `throttle`; one key for every event without it. */
const keyOf = (data: unknown, field: string | undefined): string =>
  field === undefined || typeof data !== "object" || data === null
    ? ""
    : JSON.stringify((data as Record<string, unknown>)[field] ?? null);

/** The key that a delivery stores for `debounce` or `throttle`. */
const policyKey = (policy: { readonly key?: string } | undefined, data: unknown): string | null =>
  policy === undefined ? null : keyOf(data, policy.key);

/** Exponential backoff of a retry: 30 s, 1 min, 2 min, ... at most 1 hour. */
export const backoffMs = (spent: number) =>
  Math.min(RETRY_BASE_MS * 2 ** Math.max(0, spent - 1), RETRY_MAX_MS);

const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

/** For whoever acts on their own shares alone. */
export const NOT_APPROVED: ReadonlySet<string> = new Set();
/** What several people approved for this subscription. Every check of its subscriber takes it, or it would end the wrong one. */
/** The approvals of this one, for `Holds`. */
export const runsOn = ({ id, request }: Pick<Subscription, "id" | "request">): RunsOn => ({
  request: request!,
  part: standingName(id),
});
export const approvedOf = (sql: SqlStorage, { id, request }: Pick<Subscription, "id" | "request">) =>
  request === undefined ? NOT_APPROVED : approvedFor(sql, request, standingName(id)).needs;
/**
 * The one rule for a subscriber, with no passkey (a delivery has no session to prove one) and no Ask: what several
 * people approved is in `approved`. Null when it runs, else what the subscriber lacks.
 */
function ruleProblem(
  graph: Graph,
  owner: MemberId,
  needs: readonly Requirement[],
  now: number,
  approved: ReadonlySet<string>,
) {
  const requirements = needs.filter((need) => !approved.has(canonicalJson(need)));
  if (requirements.length === 0 && needs.length > 0) return null;
  if (requirements.some((need) => need.targetKind === "card" && !graph.cards.has(need.targetId)))
    return "A card that the subscription needs is gone.";
  const verdict = evaluateRule(graph, { caller: owner, passkey: false, requirements }, now);
  if (verdict.verdict === "run") return null;
  if (verdict.verdict === "refuse" && verdict.reason === "missing" && verdict.passkeyHelps)
    return "The subscriber holds this only through a Wire that needs a passkey. Deliveries run in the background, where nobody proves a passkey, so a subscription needs a Wire with no passkey.";
  const lacks = verdict.verdict === "refuse" && verdict.reason === "missing" ? verdict.missing : [];
  const what = lacks.map(
    ({ requirement }) => `${requirement.op} on ${requirement.targetKind} ${requirement.targetId}`,
  );
  return `The subscriber lacks ${what.join(", ") || "a Wire that runs at once"}.`;
}

/**
 * Whether the subscriber may take the event: `event:<type>` at the level of the event on its subject, and for a recipe
 * handler what `github.mint_token` of a read token needs on its repo card, which holds a GitHub repo. Null when it may,
 * else what it lacks.
 */
export function eventProblem(
  graph: Graph,
  owner: MemberId,
  spec: SubscriptionSpec,
  now: number,
  approved: ReadonlySet<string>,
): string | null {
  const subject = subjectTarget(spec);
  const exists =
    subject.targetKind === "card" ? graph.cards.has(subject.targetId) : graph.rooms.has(subject.targetId);
  if (!exists) return `The subject ${subject.targetKind} ${subject.targetId} is gone.`;
  if (!graph.members.has(owner)) return `The subscriber ${owner} is gone.`;
  return ruleProblem(graph, owner, eventNeeds(graph, owner, spec), now, approved);
}

/** What a subscriber needs for each event, besides the machine of its handler. */
export function eventNeeds(graph: Graph, owner: MemberId, spec: SubscriptionSpec): Requirement[] {
  const subject = subjectTarget(spec);
  const requirements: Requirement[] = [
    { ...subject, level: eventLevel(graph, spec.on, subject.targetId), op: eventOpName(spec.on) },
  ];
  for (const code of codeOf(spec))
    if (ownRepoId(graph, owner, code.targetId) === null)
      // The files of a release need a token that writes.
      requirements.push({
        ...code,
        level: spec.files !== undefined && code.targetId === subject.targetId ? "control" : "use",
        op: "github.mint_token",
      });
  // The workflow runs with the rights and the secrets of the repo.
  if (spec.fallback !== undefined && ownRepoId(graph, owner, subject.targetId) === null)
    requirements.push({ ...subject, level: "control", op: "github.dispatch" });
  return requirements;
}
/** The keys that its runs get. */
export const keyNeeds = ({ secrets = [] }: Pick<SubscriptionSpec, "secrets">) =>
  secrets.map((id) => readAllNeed(id));
export const runNeed = (place: CardId): Requirement => ({
  ...cardTarget(place),
  level: "control",
  op: EVENTS_RUN,
});
/** Each machine that may run it now, whoever holds it. */
export function machinesOf(graph: Graph, spec: SubscriptionSpec): readonly CardId[] {
  if (!runsOnMachine(spec.handler)) return [];
  const resolved = resolveRunOn(graph, spec.runOn, null, "without");
  return "problem" in resolved ? [] : resolved.places;
}

/** The machine that keeps the files of the page of this subscription, or null when kitshn does. */
function homeOfFile(graph: Graph, { on, where: { subject } }: SubscriptionSpec): CardId | null {
  const page =
    namesUpload(on) && typeof subject === "string" ? graph.cards.get(subject as CardId) : undefined;
  return page === undefined ? null : (machinePlace(page) as CardId | null);
}

/** Whether a machine publishes this event about a card that it runs: a new row or file of a Site comes from there too. */
export const fromMachine = (type: EventType, card: Card): boolean =>
  BUILT_IN_EVENTS[type].publishedBy === "place" || (namesItem(type) && workloadDriver(card) === "site");

/**
 * The machines of `runOn` that may run a delivery, in priority order: those on which the subscriber holds `events.run`.
 * A machine where it does not is no candidate, so it never takes or blocks a delivery that another machine runs.
 */
export function authorizedPlaces(
  graph: Graph,
  owner: MemberId,
  spec: SubscriptionSpec,
  now: number,
  approved: ReadonlySet<string>,
): { readonly places: readonly CardId[] } | { readonly problem: string } {
  const resolved = resolveRunOn(graph, spec.runOn, null, "without");
  if ("problem" in resolved) return { problem: `runOn: ${resolved.problem}` };
  const home = homeOfFile(graph, spec);
  if (home !== null && !resolved.places.includes(home))
    return { problem: "The page keeps its files on its own machine. Set runOn to that machine." };
  const places: CardId[] = [];
  let passkeyProblem: string | null = null;
  for (const place of home === null ? resolved.places : [home]) {
    const problem = ruleProblem(graph, owner, [runNeed(place)], now, approved);
    if (problem === null || buildRuns(graph, owner, spec, place, now)) places.push(place);
    else if (passkeyProblem === null && problem.includes("needs a passkey")) passkeyProblem = problem;
  }
  return places.length > 0
    ? { places }
    : {
        problem:
          passkeyProblem ??
          "The subscriber holds events.run on no machine of runOn, so no machine may run its handler.",
      };
}

/** The cards whose repos a machine handler reads (`deliveries.credentials`): of its commit, and of its function. */
const codeOf = (spec: SubscriptionSpec): Target[] => {
  const commit = oneChance(spec) ? [subjectTarget(spec)] : [];
  const own = spec.handler.kind === "recipe" ? (spec.handler.repo as CardId) : null;
  return own === null || own === commit[0]?.targetId ? commit : [...commit, cardTarget(own)];
};

/** Why no token could read the code of a new subscription, so that no run of it could ever start. */
export function codeProblem(graph: Graph, owner: MemberId, spec: SubscriptionSpec): string | null {
  for (const { targetId } of codeOf(spec)) {
    const card = graph.cards.get(targetId as CardId);
    if (card && ownRepoId(graph, owner, card.id) === null && capabilityConfig(card, "repo") === null)
      return `The card ${card.id} names no GitHub repo. Deploy from its repository, or link the card first (github.link_repo).`;
  }
  return null;
}

/** Why a new `runOn` names no machine that anybody knows. A run leaves out what went away since (`authorizedPlaces`). */
export function runOnProblem(graph: Graph, spec: SubscriptionSpec): string | null {
  if (!runsOnMachine(spec.handler)) return null;
  const resolved = resolveRunOn(graph, spec.runOn, null);
  return "problem" in resolved ? `runOn: ${resolved.problem}` : null;
}

/**
 * K-2111: who reads the command that a subscription runs: its subscriber, with each of their logins, and whoever may run
 * commands on each machine that may run it, because they see it in the process list there. A passkey counts as given.
 */
export function readsCommand(
  graph: Graph,
  reader: MemberId,
  { owner, spec }: Pick<Subscription, "owner" | "spec">,
  now: number,
  approved: ReadonlySet<string>,
): boolean {
  const person = (id: MemberId) => graph.identityOf.get(id) ?? id;
  if (person(reader) === person(owner)) return true;
  if (!runsOnMachine(spec.handler)) return false;
  const found = authorizedPlaces(graph, owner, spec, now, approved);
  return (
    "places" in found &&
    found.places.every((place) => {
      const requirements = [{ ...cardTarget(place), level: "control", op: "exec.run" }] as const;
      return evaluateRule(graph, { caller: reader, passkey: true, requirements }, now).verdict === "run";
    })
  );
}

/**
 * The rule of a subscriber, checked when it subscribes and again at each publish, lease and heartbeat: it may take the
 * event (`eventProblem`), and a machine handler has a machine to run on (`authorizedPlaces`), or `place` is one of
 * them. Null when it holds, else what it lacks.
 */
export function subscriberProblem(
  graph: Graph,
  owner: MemberId,
  spec: SubscriptionSpec,
  now: number,
  approved: ReadonlySet<string>,
  place?: CardId,
): string | null {
  const problem = eventProblem(graph, owner, spec, now, approved);
  if (problem !== null || !runsOnMachine(spec.handler)) return problem;
  const authorized = authorizedPlaces(graph, owner, spec, now, approved);
  if ("problem" in authorized) return authorized.problem;
  if (place !== undefined && !authorized.places.includes(place))
    return `The subscriber holds no events.run on ${place}, or runOn no longer names it.`;
  return null;
}

/** The Wire ends that `triggerUntil` checks at most for one offline trigger. */
const MAX_UNTIL_CHECKS = 64;

/**
 * When the subscriber stops holding an offline trigger: the first of `ends` (the end times of Wires after now, sorted)
 * at which `refuses` holds, or null when no Wire end takes it away. The rule changes only when a Wire ends, so checking
 * each end in order finds that time. Past `MAX_UNTIL_CHECKS` ends it answers the last one checked: the trigger ends too
 * early rather than too late, and the push that follows the end of that Wire (the alarm expires it, a graph change)
 * sends the next `until`.
 */
export function triggerUntil(ends: readonly number[], refuses: (at: number) => boolean): number | null {
  for (const [index, at] of ends.entries()) {
    if (index === MAX_UNTIL_CHECKS) return ends[index - 1]!;
    if (refuses(at)) return at;
  }
  return null;
}

/** Why a spec cannot be stored, or null: the shape rules that the schema cannot say. */
export function specProblem(spec: SubscriptionSpec): string | null {
  if (spec.handler.kind === "recipe" && !spec.handler.revision)
    return "A recipe handler needs the full deployed Git revision.";
  return subscriptionShapeProblems(spec)[0]?.message ?? null;
}

/** Whether the card takes new files that this handler of its Room cannot get. */
const missed = (graph: Graph, { spec }: Pick<Subscription, "spec">, card: Card | undefined): boolean =>
  card !== undefined && activeConfigOf(card)?.uploads?.enabled === true && missesFiles(graph, card, spec);

/**
 * The Sites that a handler of a Room covers and whose new files it cannot get, as far as the subscriber may know them.
 * `all`: it gets files of no other Site there.
 */
export function missedSites(
  graph: Graph,
  owner: MemberId,
  spec: SubscriptionSpec,
  now: number,
  approved: ReadonlySet<string>,
) {
  const sites = [...graph.cards.values()].filter(
    (card) =>
      (missed(graph, { spec }, card) || isSubject(graph, spec, card.id)) &&
      uploadProblem(graph, owner, card.id, now, approved) === null,
  );
  const cardIds = sites.filter((card) => missed(graph, { spec }, card)).map(({ id }) => id);
  return cardIds.length === 0
    ? null
    : { text: missedFilesText(cardIds), all: cardIds.length === sites.length };
}

/** Whether the card is the subject of the spec: the card itself, or a card of its Room or of a Folder of it. */
export function isSubject(graph: Graph, spec: SubscriptionSpec, cardId: CardId): boolean {
  const card = graph.cards.get(cardId);
  return card === undefined ? spec.where.subject === cardId : startsFrom(graph, card, spec);
}

/**
 * Whether an edit changes nothing that the runs rest on. What already runs keeps the time limit and the code of the
 * function that it started with. Each deploy moves that code (`revision`), also when the recipe says the same.
 */
const onlyLimits = (old: SubscriptionSpec, next: SubscriptionSpec): boolean => {
  const rest = ({ timeout: _t, notify: _n, retry: _r, handler, ...same }: SubscriptionSpec) =>
    canonicalJson({ ...same, handler: { ...handler, revision: null } });
  return rest(old) === rest(next);
};
const matches = (spec: SubscriptionSpec, data: unknown) => matchesEvent(spec.where.match, data);

export const checkNeed = (cardId: CardId): Requirement => ({
  ...cardTarget(cardId),
  level: "control",
  op: "github.set_check_run",
});
/** Whether the commit of a run may show how it goes. */
export const writesCheck = (
  graph: Graph,
  owner: MemberId,
  cardId: CardId,
  now: number,
  approved: ReadonlySet<string>,
) =>
  ownRepoId(graph, owner, cardId) !== null ||
  ruleProblem(graph, owner, [checkNeed(cardId)], now, approved) === null;

type Attempt = Pick<
  Execution,
  "attempt" | "owner" | "authority" | "revision" | "startedAt" | "endedAt" | "state"
> & {
  /** Set for a run that is a Job. */
  readonly log?: "jobs.output";
  /** Set for a run with `files`: its exit is not its end. */
  readonly publishes?: true;
  /** What the build said when it gave this machine up, or failed, or why the machine had no code for it. */
  readonly why?: string;
  /** The machine still gets the code, and that takes long. */
  readonly gettingCode?: true;
  /** The build said itself that this machine cannot run it (`NOT_HERE_EXIT`). So this attempt says nothing about the commit. */
  readonly gaveBack?: true;
};
const attemptsOf = (row: DeliveryRow): Attempt[] => JSON.parse(row.attempts) as Attempt[];
const executionOf = (row: DeliveryRow, attempt: Attempt): Execution => {
  const { publishes: _publishes, why: _why, gettingCode: _code, gaveBack: _back, ...shown } = attempt;
  return {
    id: deliveryExecutionId(row.id, attempt.attempt),
    origin: "event",
    target: row.target,
    log: "delivery",
    ...shown,
    commandId: row.command_id,
    parentExecutionId: row.parent_execution_id,
  };
};
// Keep the complete automatic retry window (20 attempts and 50 snoozes), even with repeated manual replays.
const finishAttempt = (row: DeliveryRow, state: Execution["state"], now: number, { code, why }: JobEnd) => {
  const attempts = attemptsOf(row);
  const last = attempts.at(-1);
  if (last && last.endedAt === null)
    attempts[attempts.length - 1] = {
      ...last,
      state,
      endedAt: state === "stopping" ? null : now,
      ...(why && { why }),
      ...(code === NOT_HERE_EXIT && { gaveBack: true as const }),
    };
  return JSON.stringify(attempts);
};

/** How the process of a run ended, for its Job. `notHere`: the machine gave it back, which is no failure. */
interface JobEnd {
  readonly code?: number | null;
  readonly signal?: string | null;
  readonly reason?: string;
  readonly notHere?: true;
  readonly why?: string | undefined;
}
/** GitHub Actions never started a job of the workflow. */
const NO_MACHINE: JobEnd = { notHere: true, reason: "GitHub had no machine free" };
/**
 * The end of a delivery whose attempt may still run: its machine kills it when the lease would have ended (K-2117), also
 * when nobody hears of it again. `next_at` keeps that time, and the alarm ends the attempt then.
 */
const stoppedBy = (now: number) =>
  `lease_until = NULL, next_at = CASE WHEN state = 'leased' THEN CASE target WHEN 'edge-fallback'
     THEN min(lease_until, ${now + WORKFLOW_STOP_MS}) ELSE lease_until END END`;
/** The condition of the index `deliveries_stopping`. */
const STILL_STOPPING = "state NOT IN ('pending', 'leased') AND next_at IS NOT NULL";
/**
 * The `next_at` of a run that a machine gave back. It is due before every other run, so a claim finds it without a look
 * at the runs that no machine had yet, which all wait for the same machine.
 */
const FIRST_IN_LINE = 0;
/** Whether a build had its first lease. */
const hasStarted = (row: DeliveryRow, spec: SubscriptionSpec) => oneChance(spec) && row.attempt > 0;
/**
 * Whether a build waits also for the ones that started and wait. Only a `fallback` ends such a wait for sure
 * (`start_by`). Without one, a machine that never takes the older build would stop the queue for good.
 */
const waitsForStarted = (row: DeliveryRow, spec: SubscriptionSpec) =>
  oneChance(spec) && spec.fallback !== undefined && !hasStarted(row, spec);
/** A build that started and waits for its next machine or its next round. The index `deliveries_queue` finds it at once. */
const STARTED_AND_WAITS = `state = 'pending' AND target IN ('machine', 'edge-fallback') AND place_id IS NULL AND next_at = ${FIRST_IN_LINE}`;
/** Marks a Job as `requestJobStop` does, until its machine says that the process is gone. */
const STOPPING = "progress = json_set(progress, '$.stopped', json('true'))";

/** The machines that had this run since it was published or started again. Each lease is in the log of attempts. */
export const hadIt = (row: DeliveryRow): ReadonlySet<CardId | null> =>
  new Set(attemptsOf(row).flatMap(({ attempt, owner }) => (attempt > row.attempt_base ? [owner] : [])));

/** What each machine said that had the run, for the person who reads why nothing ran it. */
const givenBack = (row: DeliveryRow, why: string) =>
  `${row.attempt > row.attempt_base + 1 && row.error !== null ? `${row.error} ` : ""}${row.place_id} ${why}.`.slice(
    0,
    1000,
  );

interface AfterRun {
  readonly state: DeliveryState;
  readonly execution: "succeeded" | "failed" | "retry" | "snooze";
  readonly error: string | null;
  readonly nextAt?: number;
  /** Why, on the Job: only what everybody who sees the card may read. */
  readonly reason?: string;
  /** Another machine comes first now. */
  readonly givenBack?: true;
}

/**
 * What follows from the end of a run. With one chance, a machine that cannot run it gives it back at once, and any other
 * failure is the result. Everything else tries again until its attempts are spent.
 */
function afterRun(row: DeliveryRow, spec: SubscriptionSpec, end: RunEnd, now: number): AfterRun {
  if (end._tag === "exited" && end.code === 0 && spec.files !== undefined) {
    const {
      release = { problem: "The build passed, but its machine did not say what became of the files." },
    } = end;
    if ("problem" in release)
      return { state: "failed", execution: "failed", error: release.problem, reason: release.problem };
  }
  if (end._tag === "ack" || (end._tag === "exited" && end.code === 0))
    return { state: "succeeded", execution: "succeeded", error: null };
  if (end._tag === "term")
    return { state: "dead", execution: "failed", error: end.reason, reason: notStarted() };
  if (end._tag === "snooze")
    return row.snoozes >= MAX_SNOOZES
      ? {
          state: "failed",
          execution: "failed",
          error: `Snoozed ${row.snoozes} times, the most that a delivery may.`,
        }
      : { state: "pending", execution: "snooze", error: null, nextAt: now + end.delay };
  const exited = end._tag === "exited" ? end : null;
  const notHere = exited?.code === NOT_HERE_EXIT;
  const why =
    end._tag === "not-started"
      ? end.reason
      : exited === null
        ? null
        : exited.timedOut === true
          ? "The run took longer than its timeout, so it was stopped."
          : exited.code === null
            ? exited.signal === null
              ? "The machine lost the process of the command."
              : `The command ended by the signal ${exited.signal}.`
            : exited.why
              ? `${notHere ? "The machine gave it back" : "The build failed"}: ${exited.why}`
              : `The command ended with exit code ${exited.code}.`;
  if (oneChance(spec)) {
    if (exited !== null && !notHere)
      return {
        state: "failed",
        execution: "failed",
        error: why,
        ...(exited.code === null && why !== null ? { reason: why } : {}),
      };
    const said = notHere
      ? `gave it back${exited?.why ? `: ${exited.why}` : ` (exit ${NOT_HERE_EXIT})`}`
      : `could not start it: ${why ?? "no reason"}`;
    return {
      state: "pending",
      execution: "retry",
      error: givenBack(row, said.replace(/\.$/, "")),
      nextAt: FIRST_IN_LINE,
      givenBack: true,
      ...(notHere ? {} : { reason: notStarted(end._tag === "not-started" ? end.shown : undefined) }),
    };
  }
  const spent = row.attempt - row.attempt_base - row.snoozes;
  if (spent >= (spec.retry?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS))
    return {
      state: "failed",
      execution: "failed",
      error: `Failed after ${spent} attempts.${why === null ? "" : ` ${why}`}`,
    };
  return {
    state: "pending",
    execution: "retry",
    error: why ?? "The handler asked to retry.",
    nextAt: now + ((end._tag === "retry" ? end.delay : undefined) ?? backoffMs(spent)),
    ...(notHere ? { givenBack: true } : {}),
  };
}

/** The release that has the files of a run that passed, or null. */
export function releaseOf({ state, receipt }: Pick<DeliveryRow, "state" | "receipt">): Release | null {
  if (state !== "succeeded" || receipt === null) return null;
  const { release } = JSON.parse(receipt) as { readonly release?: Release };
  return release ?? null;
}

const toView = (row: DeliveryRow): DeliveryView => ({
  ...((release) => release && { release })(releaseOf(row)),
  executions: attemptsOf(row).map((attempt) => executionOf(row, attempt)),
  target: row.target,
  subscriptionVersion: row.subscription_version,
  id: row.id,
  subscriptionId: row.subscription_id,
  event: JSON.parse(row.event) as EventEnvelope,
  state: row.state,
  attempt: row.attempt,
  snoozes: row.snoozes,
  placeId: row.place_id as CardId | null,
  nextAt: row.state === "pending" && row.next_at !== FIRST_IN_LINE ? row.next_at : null,
  leaseUntil: row.lease_until,
  error: row.error,
  fallback: row.target === "edge-fallback",
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/** One write of the engine: the rows that it returned and the rows that it wrote, indexes included. */
type Exec = (
  query: string,
  ...bindings: unknown[]
) => { readonly rows: readonly Record<string, SqlStorageValue>[]; readonly rowsWritten: number };

type SubscriptionRow = {
  id: string;
  owner: string;
  spec: string;
  approval: string | null;
  version: number;
  created_at: number;
  updated_at: number;
};
/**
 * A newer version may have written a subscription that this one cannot read, such as one on an event that it does not
 * know. It stays in the table with its waiting deliveries, takes no event, and never stops the others.
 */
function* readSubscriptions(
  sql: SqlStorage,
  type: EventType | null,
  or: EventType | null = type,
): Generator<Subscription> {
  for (const row of sql.exec<SubscriptionRow>(
    `SELECT id, owner, spec, json_extract(spec,'$.approval') AS approval, version, created_at, updated_at FROM event_subscriptions
     WHERE retired_at IS NULL AND (?1 IS NULL OR event_type IN (?1, ?2)) ORDER BY created_at, id`,
    type,
    or,
  ))
    try {
      yield {
        id: row.id,
        owner: row.owner as MemberId,
        version: row.version,
        spec: decodeSpec(row.spec),
        ...(row.approval === null ? {} : { request: row.approval }),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    } catch {
      console.error(`v3 subscription ${row.id} skipped: this version cannot read it`);
    }
}
export const uploadHandlers = (sql: SqlStorage) => [...readSubscriptions(sql, "site.uploaded")];
/** Of uploads and of new rows, for a request that opens a Site to strangers. */
export const visitorHandlers = (sql: SqlStorage) => [
  ...readSubscriptions(sql, "site.uploaded", "site.submitted"),
];

/** What the code of a repository starts on machines: a command or a function, by a push, a tag or a pull request. */
export const codeHandlers = (sql: SqlStorage) =>
  [...readSubscriptions(sql, null)].filter(
    ({ spec: { on, handler } }) =>
      handler.kind !== "op" &&
      (on === "github.pushed" || on === "github.tagged" || on === "github.pr_synced"),
  );

/** What to say of a card whose new files start nothing in its Room, or null. */
export const missedIn = (sql: SqlStorage, graph: Graph, card: Card) =>
  uploadHandlers(sql).some((sub) => missed(graph, sub, card)) ? missedFilesText([card.id]) : null;

export type PublishResult = { readonly deliveries: number; readonly skipped: number };

/**
 * The engine of one Durable Object. It keeps the subscriptions in memory, so a publish that nobody subscribes to reads
 * and writes nothing; every write of a subscription drops that cache.
 */
export class EventEngine {
  #byType: Map<EventType, Subscription[]> | null = null;
  readonly #storage: Pick<DurableObjectStorage, "sql" | "transactionSync">;
  /** The deliveries that ended since the last `takeEnded`, which their subscribers hear of. */
  #ended: EndedDelivery[] = [];
  #jobs: string[] = [];

  constructor(storage: Pick<DurableObjectStorage, "sql" | "transactionSync">) {
    this.#storage = storage;
  }

  get #sql() {
    return this.#storage.sql;
  }

  /** Runs `body` in one transaction; a rollback also forgets the ends that it noted. */
  #atomic<T>(body: () => T): T {
    const mark = this.#ended.length;
    const jobs = this.#jobs.length;
    try {
      return this.#storage.transactionSync(body);
    } catch (error) {
      this.#ended.length = mark;
      this.#jobs.length = jobs;
      throw error;
    }
  }

  /** The Jobs of runs that started or changed since the last `takeJobs`, for the tabs. */
  takeJobs(): string[] {
    const jobs = this.#jobs;
    this.#jobs = [];
    return jobs;
  }

  #noteJobs(rows: readonly Record<string, SqlStorageValue>[]) {
    for (const { id } of rows) if (typeof id === "string") this.#jobs.push(id);
  }

  /**
   * The Job of a run (events/run-is-a-job). Its id is the id of the attempt, so each finds the other with no column for
   * it. `job_causes` counts the depth, so a chain through `job.ended` stops.
   */
  #startJob(
    exec: Exec,
    sub: Subscription,
    row: DeliveryRow,
    placeId: CardId,
    cardId: CardId | null,
    now: number,
  ) {
    const id = deliveryExecutionId(row.id, row.attempt);
    const event = JSON.parse(row.event) as EventEnvelope;
    const progress = {
      origin: "event",
      ...(namesCommit(event.type) && { builds: builtBy(event) }),
      commandId: row.command_id,
      parentExecutionId: row.parent_execution_id,
      requirements: [{ ...cardTarget(placeId), level: "control", op: EVENTS_RUN }],
    };
    exec(
      `INSERT INTO jobs (id, place_id, card_id, kind, caller, state, progress, summary, created_at)
       VALUES (?, ?, ?, 'exec.run', ?, 'running', ?, ?, ?)`,
      id,
      placeId,
      cardId,
      sub.owner,
      JSON.stringify(progress),
      `${sub.spec.recipe?.name ?? sub.spec.on}${placeId === PLACE_EDGE_ID ? " on GitHub Actions" : ""}`,
      now,
    );
    exec("INSERT INTO job_causes (job_id, delivery_id, depth) VALUES (?, ?, ?)", id, row.id, row.depth);
    this.#jobs.push(id);
  }

  /** Ends the current attempt as `state`, and its Job with it. Answers the new `attempts` of the row. */
  #finish(exec: Exec, row: DeliveryRow, state: Execution["state"], now: number, how: JobEnd = {}): string {
    const last = attemptsOf(row).at(-1);
    if (last?.log === "jobs.output" && last.endedAt === null) {
      const id = deliveryExecutionId(row.id, last.attempt);
      const active = "WHERE id = ?1 AND state = 'running' RETURNING id";
      this.#noteJobs(
        state === "stopping"
          ? exec(`UPDATE jobs SET ${STOPPING} ${active}`, id).rows
          : exec(
              `UPDATE jobs SET state = ?2, exit_code = ?3, signal = ?4, ended_at = ?5,
                 summary = summary || COALESCE(': ' || ?6, '') ${active}`,
              id,
              how.notHere === true || state === "canceled"
                ? "canceled"
                : state === "succeeded" || state === "lost"
                  ? state
                  : "failed",
              how.code ?? null,
              how.signal ?? null,
              now,
              how.reason ?? null,
            ).rows,
      );
    }
    return finishAttempt(row, state, now, how);
  }

  /** Notes the end of a delivery when its subscription's `notify` (default `on-fail`) pushes it. */
  #noteEnd(sub: Subscription | null, deliveryId: string, event: string, state: DeliveryState): void {
    if (sub === null || (state !== "succeeded" && state !== "failed" && state !== "dead")) return;
    const notify = sub.spec.notify ?? "on-fail";
    if (notify === "never" || (state === "succeeded" && notify !== "always")) return;
    const { type, subject } = JSON.parse(event) as EventEnvelope;
    this.#ended.push({
      deliveryId,
      subscriptionId: sub.id,
      owner: sub.owner,
      type,
      subject: subject as CardId,
      state,
      name: sub.spec.recipe?.name ?? type,
      asked: sub.spec.notify !== undefined,
    });
  }

  /** The deliveries that ended since the last call, for the pushes to their subscribers. */
  takeEnded(): EndedDelivery[] {
    const ended = this.#ended;
    this.#ended = [];
    return ended;
  }

  /** Drops the cache of subscriptions; the next read loads them again. */
  invalidate(): void {
    this.#byType = null;
  }

  #subscriptions(): Map<EventType, Subscription[]> {
    if (this.#byType !== null) return this.#byType;
    const byType = new Map<EventType, Subscription[]>(EVENT_TYPES.map((type) => [type, []]));
    for (const sub of readSubscriptions(this.#sql, null)) byType.get(sub.spec.on)!.push(sub);
    this.#byType = byType;
    return byType;
  }

  subscription(id: string): Subscription | null {
    for (const list of this.#subscriptions().values()) {
      const found = list.find((each) => each.id === id);
      if (found !== undefined) return found;
    }
    return null;
  }

  allSubscriptions(): Subscription[] {
    return [...this.#subscriptions().values()].flat();
  }

  /** Whether any subscription takes events of `type`: from the cache, so an event that none takes reads nothing. */
  subscribed(type: EventType): boolean {
    return this.#subscriptions().get(type)!.length > 0;
  }

  // ── The daily row budget ───────────────────────────────────────────────────

  /** The rows that the engine wrote today (UTC). */
  rowsToday(now: number): number {
    return Number(store.getMeta(this.#sql, `${BUDGET_PREFIX}${utcDay(now)}`) ?? 0);
  }

  /** The most rows of a day on the plan of the account. */
  #budget(): number {
    return planOf(this.#sql) === "paid" ? EVENT_ROWS_PER_DAY_PAID : EVENT_ROWS_PER_DAY;
  }
  /** Whether `used` rows pass the budget. A usual day asks nobody for the plan. */
  #over = (used: number): boolean => used > EVENT_ROWS_PER_DAY && used > this.#budget();

  /** Counts rows written, and drops the counts of earlier days. */
  #spend(now: number, rows: number): void {
    if (rows <= 0) return;
    const key = `${BUDGET_PREFIX}${utcDay(now)}` as const;
    const used = store.getMeta(this.#sql, key);
    if (used === null)
      this.#sql.exec(
        "DELETE FROM meta WHERE key >= ? AND key < ? AND key != ?",
        BUDGET_PREFIX,
        `${BUDGET_PREFIX}~`,
        key,
      );
    store.putMeta(this.#sql, key, String(Number(used ?? 0) + rows + 1));
  }

  /** Runs `write` and counts what it wrote. Every write of the engine goes through it. */
  #write(now: number, write: (exec: Exec) => void, sql = this.#sql): void {
    let rows = 0;
    write((query, ...bindings) => {
      const cursor = sql.exec(query, ...bindings);
      // A cursor runs as it is read: read it to the end before its count.
      const read = cursor.toArray();
      rows += cursor.rowsWritten;
      return { rows: read, rowsWritten: cursor.rowsWritten };
    });
    this.#spend(now, rows);
  }

  // ── Subscriptions ──────────────────────────────────────────────────────────

  /**
   * The caller commits all changes and History in one transaction. Invalidate before any write that can roll back.
   * An edit ends what runs, unless it changes only limits. The caller hands the answer to `carryOver`, once the approvals
   * of the new version are stored.
   */
  putSubscription(
    id: string,
    owner: MemberId,
    spec: SubscriptionSpec,
    now: number,
    created: number,
    approval?: string,
  ): Edited {
    const subject = subjectTarget(spec);
    const old = this.subscription(id);
    // What did not start before its approvals ended never runs, also not on new ones.
    const stood = old === null || (this.#approved(old)?.stands ?? true);
    if (old !== null && !stood) this.#drop(old, this.#unstarted(old), now);
    let runs: readonly string[] = [];
    this.invalidate();
    this.#write(now, (exec) => {
      const [row] = exec(
        `INSERT INTO event_subscriptions (id, owner, event_type, subject_kind, subject_id, spec, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET spec = excluded.spec, version = version + 1, updated_at = excluded.updated_at
         WHERE owner = excluded.owner AND subject_id = excluded.subject_id AND subject_kind = excluded.subject_kind
           AND event_type = excluded.event_type AND retired_at IS NULL RETURNING version`,
        id,
        owner,
        spec.on,
        subject.targetKind,
        subject.targetId,
        approval === undefined
          ? encodeSpec(spec)
          : JSON.stringify({ ...(JSON.parse(encodeSpec(spec)) as object), approval }),
        created,
        now,
      ).rows;
      if (!row) throw new EventError("invalid", "The subscription identity changed.");
      const version = Number(row["version"]);
      if (version === 1) return;
      if (old === null || !stood)
        this.#fence(exec, id, stood ? `${SUBSCRIPTION_EDITED}.` : APPROVALS_ENDED, now);
      else if (onlyLimits(old.spec, spec))
        // From now on the new version decides whether they may go on.
        exec(
          "UPDATE deliveries SET subscription_version = ? WHERE subscription_id = ? AND state IN ('pending', 'leased')",
          version,
          id,
        );
      else {
        runs = this.#sql
          .exec<{ id: string }>(
            "SELECT id FROM deliveries WHERE subscription_id = ? AND state IN ('pending', 'leased') ORDER BY created_at, id",
            id,
          )
          .toArray()
          .map((open) => open.id);
        this.#fence(exec, id, `${SUBSCRIPTION_EDITED}.`, now, ["leased"]);
      }
    });
    return { old: old?.spec ?? null, runs };
  }

  /**
   * Takes the open runs of an edited subscription over to its new version (`events/edited-build`), the oldest first. What
   * waits moves there. A build that ran starts again as a new run of the same event, and goes on with its check. Both are
   * judged like a new event: the filter here, the rights and the approvals here or at the claim.
   */
  carryOver(graph: Graph, id: string, { old, runs }: Edited, now: number, isOnline: IsOnline): void {
    if (old === null || runs.length === 0) return;
    const sub = this.subscription(id)!;
    const { spec, owner } = sub;
    const [was, build] = [oneChance(old), oneChance(spec)];
    const approved = approvedOf(this.#sql, sub);
    // A new `revision` is other code too, and the claim looks at that.
    const code = ({ handler }: SubscriptionSpec) => canonicalJson({ ...handler, revision: null });
    const sameCode = code(old) === code(spec);
    const carry = (exec: Exec, row: DeliveryRow) => {
      const waits = row.state === "pending";
      // `#fence` ended it already, and gave the reason.
      if (!waits && !was) return;
      const event = JSON.parse(row.event) as EventEnvelope;
      const ends = (error: string, state: DeliveryState = "canceled") =>
        exec(
          "UPDATE deliveries SET state = ?, next_at = CASE state WHEN 'pending' THEN NULL ELSE next_at END, error = ?, updated_at = ? WHERE id = ?",
          state,
          error,
          now,
          row.id,
        );
      if (was !== build) return ends(OTHER_KIND);
      if (!matches(spec, event.data) || startsNothing(spec.handler, event))
        return ends(was ? NOT_TAKEN : EVENT_NOT_TAKEN);
      if (waits) return this.#move(exec, graph, sub, row, event, approved, now, isOnline, sameCode, ends);
      if (editsOf(this.#sql, row.id) >= MAX_EDITS) return ends(EDITED_TOO_OFTEN);
      const next = { ...event, id: crypto.randomUUID() };
      const problem =
        eventProblem(graph, owner, spec, now, approved) ?? rowProblem(graph, sub, next, now, approved);
      const cause = { commandId: row.command_id, parentExecutionId: row.parent_execution_id };
      const run =
        problem === null ? this.#deliver(exec, graph, sub, next, now, isOnline, cause, { after: row }) : null;
      if (run === null) return ends(`${EDITED}. ${problem ?? "Another run goes on."}`);
      takeCheck(this.#sql, exec, row.id, run);
      ends(STARTS_AGAIN);
    };
    this.#atomic(() =>
      this.#write(now, (exec) => {
        for (const run of runs) carry(exec, this.#row(run)!);
      }),
    );
    // The transaction of the caller can still roll back.
    this.invalidate();
  }

  /** A run that waits goes on under the new version, in its old place. A build gets each machine and each round anew. */
  #move(
    exec: Exec,
    graph: Graph,
    sub: Subscription,
    row: DeliveryRow,
    event: EventEnvelope,
    approved: ReadonlySet<string>,
    now: number,
    isOnline: IsOnline,
    sameCode: boolean,
    ends: (error: string, state: DeliveryState) => unknown,
  ) {
    const { spec, owner } = sub;
    const build = oneChance(spec);
    let target: ExecutionTarget = runsOnMachine(spec.handler) ? "machine" : "edge-op";
    let place: string | null = null;
    if (target === "machine") {
      const machines = authorizedPlaces(graph, owner, spec, now, approved);
      if ("problem" in machines) return ends(machines.problem, "dead");
      // A machine that is away only for a moment gets it still, until `start_by`.
      if (row.target === "edge-fallback" && spec.fallback !== undefined && !machines.places.some(isOnline))
        target = "edge-fallback";
      // A try that waits for its own machine (`wait-for-place`) goes on with that.
      else if (!build && machines.places.some((each) => each === row.place_id)) place = row.place_id;
    }
    const key = keyOf(event.data, concurrencyOf(spec)?.key);
    if (!this.#admits(exec, sub, event, key, now)) return ends("Another run goes on.", "dropped");
    const starts = build || row.attempt === 0;
    exec(
      `UPDATE deliveries SET subscription_version = ?, target = ?, start_by = ?, concurrency_key = ?, debounce_key = ?,
         throttle_key = ?, place_id = ?, checkpoint = ?, error = NULL, updated_at = ?
         ${build ? ", attempt_base = attempt, snoozes = 0" : ""} WHERE id = ?`,
      sub.version,
      target,
      target === "edge-fallback" || !starts ? null : startBy(spec, Math.max(now, row.next_at ?? now)),
      key,
      policyKey(spec.debounce, event.data),
      policyKey(spec.throttle, event.data),
      place,
      sameCode ? row.checkpoint : null,
      now,
      row.id,
    );
    if (build) oweEdit(exec, row.id, now);
  }

  #fence(exec: Exec, id: string, reason: string, now: number, states = ["pending", "leased"]) {
    this.#noteJobs(
      exec(
        `UPDATE jobs SET ${STOPPING} WHERE state='running'
           AND id IN (SELECT id || '_' || attempt FROM deliveries WHERE subscription_id=? AND state='leased') RETURNING id`,
        id,
      ).rows,
    );
    exec(
      `UPDATE deliveries SET state='canceled', ${stoppedBy(now)}, error=?, updated_at=?,
      attempts=CASE WHEN state='leased' AND json_array_length(attempts)>0 THEN json_set(attempts,'$[#-1].state','stopping') ELSE attempts END
      WHERE subscription_id=? AND state IN (${sqlList(states)})`,
      reason,
      now,
      id,
    );
  }

  deleteSubscription(id: string, now: number, reason = SUBSCRIPTION_GONE): void {
    this.invalidate();
    this.#write(now, (exec) => {
      this.#fence(exec, id, reason, now);
      exec("UPDATE event_subscriptions SET retired_at = ? WHERE id = ?", now, id);
    });
  }

  /** A retired subject never grants access to an old event through its replacement. */
  retiredIds(owner: MemberId): string[] {
    return this.#sql
      .exec<{ id: string }>(
        "SELECT id FROM event_subscriptions WHERE retired_at IS NOT NULL AND owner = ?",
        owner,
      )
      .toArray()
      .map((row) => row.id);
  }

  #approved(sub: Subscription): Approved | undefined {
    return sub.request === undefined ? undefined : approvedFor(this.#sql, sub.request, standingName(sub.id));
  }
  /** Whether this run rests on approvals. */
  rests(deliveryId: string): boolean {
    const row = this.#row(deliveryId);
    return row !== null && this.subscription(row.subscription_id)?.request !== undefined;
  }
  /** Whether this machine could start something now that rests on approvals. Only that waits until kitshn knows more. */
  restsDue(graph: () => Graph, placeOf: (graph: Graph) => CardId | null, now: number): boolean {
    const subs = this.allSubscriptions().filter(({ request }) => request !== undefined);
    if (subs.length === 0) return false;
    const current = graph();
    const place = placeOf(current);
    const onEdge = place === PLACE_EDGE_ID;
    return subs.some(
      ({ id, spec }) =>
        (onEdge ? spec.fallback !== undefined : machinesOf(current, spec).includes(place as CardId)) &&
        this.#sql
          .exec(
            `SELECT 1 FROM deliveries WHERE subscription_id = ? AND state = 'pending' AND next_at <= ?
               AND target ${onEdge ? "!=" : "="} 'machine' AND (place_id IS NULL OR place_id = ?) LIMIT 1`,
            id,
            now,
            place,
          )
          .toArray().length > 0,
    );
  }
  /** What a run that already started may still do: its approvals count until it is over. */
  problemOf(graph: Graph, sub: Subscription, row: DeliveryRow, now: number, place: CardId): string | null {
    return deliveryProblem(graph, sub, row, now, place, approvedOf(this.#sql, sub));
  }
  /** Those that rest on approvals, for `endLostStanding`. */
  approved(graph: () => Graph, now: number) {
    let loaded: Graph | undefined;
    return this.allSubscriptions().flatMap((sub) => {
      const { id, owner, spec, request } = sub;
      const covers = () => {
        const [current, approved] = [(loaded ??= graph()), approvedOf(this.#sql, sub)];
        return (
          subscriberProblem(current, owner, spec, now, approved) === null &&
          keyNeeds(spec).every((need) => holdsNeed(current, owner, need, approved, now))
        );
      };
      return request === undefined ? [] : [{ request, name: standingName(id), covers }];
    });
  }
  /** Whether GitHub Actions has something that rests on approvals and did not start yet. */
  restsAtGitHub(): boolean {
    return this.allSubscriptions().some(
      (sub) =>
        sub.request !== undefined && sub.spec.fallback !== undefined && this.#unstarted(sub).length > 0,
    );
  }
  #unstarted(sub: Subscription): DeliveryRow[] {
    return this.#sql
      .exec<DeliveryRow>(
        "SELECT * FROM deliveries WHERE subscription_id = ? AND state IN ('pending', 'leased')",
        sub.id,
      )
      .toArray()
      .filter(({ id, state }) => state === "pending" || workflowWaits(this.#sql, id));
  }
  /**
   * The lease of GitHub Actions, as `heartbeat`. Before the workflow starts, the people must still stand by it: the
   * alarm tells GitHub before it looks at the approvals.
   */
  keepWorkflow(
    graph: Graph,
    lease: { readonly deliveryId: string; readonly attempt: number },
    now: number,
    holds: Holds,
  ): boolean {
    if (this.heartbeat(graph, PLACE_EDGE_ID, lease, now) !== "ok") return false;
    const row = this.#row(lease.deliveryId)!;
    const sub = this.subscription(row.subscription_id)!;
    if (sub.request === undefined || !workflowWaits(this.#sql, row.id)) return true;
    if (this.#approved(sub)!.stands && holds(runsOn(sub), now)) return true;
    this.#drop(sub, [row], now);
    return false;
  }
  #drop(sub: Subscription, rows: readonly DeliveryRow[], now: number): void {
    const dropped = rows.filter((row) => this.#end(row, "dropped", APPROVALS_ENDED, now)).length;
    if (dropped > 0) countDropped(this.#sql, sub.request!, standingName(sub.id), dropped);
  }
  /** What did not start before the approvals ended never runs, also not on new ones. */
  dropEnded(now: number): void {
    const ended = readOnce(this.#sql, () =>
      this.allSubscriptions().filter((sub) => sub.request !== undefined && !this.#approved(sub)!.stands),
    );
    for (const sub of ended) this.#drop(sub, this.#unstarted(sub), now);
  }

  #cause(event: EventEnvelope): ExecutionCause {
    if (event.type === "job.ended" && event.source === "kitshn") {
      const job = store.getJob(this.#sql, event.id);
      if (job) return jobCause(job);
    }
    return event.causationId === null
      ? { commandId: null, parentExecutionId: null }
      : deliveryCause(this.#sql, event.causationId);
  }

  // ── Publish ────────────────────────────────────────────────────────────────

  /**
   * Writes one delivery for each subscription that takes the event and whose subscriber still holds it. With no such
   * subscription it reads nothing from SQLite and writes nothing. Throws `EventError` when the day's budget is spent,
   * so the fan-out stops before Cloudflare's limit, never in the middle of it.
   */
  publish(
    graph: Graph,
    event: EventEnvelope,
    now: number,
    isOnline: IsOnline,
    origin?: ExecutionCause,
  ): PublishResult {
    if (!isEventType(event.type)) throw new EventError("invalid", `No event type ${String(event.type)}.`);
    const taking = this.#subscriptions()
      .get(event.type)!
      .filter(
        (sub) =>
          isSubject(graph, sub.spec, event.subject) || missed(graph, sub, graph.cards.get(event.subject)),
      )
      .map((sub) => ({ sub, shown: shownTo(graph, sub.owner, event, now) }))
      .filter(({ sub, shown }) => matches(sub.spec, shown.data));
    if (taking.length === 0) return { deliveries: 0, skipped: 0 };
    if (this.#over(this.rowsToday(now) + taking.length * ROWS_PER_DELIVERY)) {
      console.error(
        JSON.stringify({
          event: "v3-event-budget",
          type: event.type,
          used: this.rowsToday(now),
          limit: this.#budget(),
        }),
      );
      throw new EventError(
        "budget",
        `kitshn wrote its ${this.#budget()} event rows of today (UTC), so it delivers no event until midnight UTC.`,
      );
    }
    const cause = origin ?? this.#cause(event);
    let deliveries = 0;
    let skipped = 0;
    this.#atomic(() =>
      this.#write(now, (exec) => {
        for (const { sub, shown } of taking) {
          const written = this.#deliver(exec, graph, sub, shown, now, isOnline, cause);
          if (written !== null) deliveries += 1;
          else skipped += 1;
        }
      }),
    );
    return { deliveries, skipped };
  }

  /**
   * One subscription takes one event: the policies decide whether a row is written. Returns the id of the run, or null.
   * `again`: a person starts it, so neither `debounce` nor `throttle` counts it. `after`: it takes the place of this run,
   * which passed both before. It keeps the place of that one in the line, and waits for a machine that is away.
   */
  #deliver(
    exec: Exec,
    graph: Graph,
    sub: Subscription,
    event: EventEnvelope,
    now: number,
    isOnline: IsOnline,
    cause: ExecutionCause,
    { again, after }: { readonly again?: true; readonly after?: DeliveryRow } = {},
  ): string | null {
    const { spec } = sub;
    if (startsNothing(spec.handler, event)) return null;
    const { debounce, throttle }: Pick<SubscriptionSpec, "debounce" | "throttle"> =
      again || after ? {} : spec;
    const concurrency = concurrencyOf(spec);
    // Guard against a cached subscription whose row was cascade-deleted by a card/Room/Member delete trigger.
    if (
      this.#sql
        .exec(
          "SELECT 1 FROM event_subscriptions WHERE id = ? AND version = ? AND retired_at IS NULL",
          sub.id,
          sub.version,
        )
        .toArray().length === 0
    ) {
      this.invalidate();
      return null;
    }
    // A subscriber that lost the event, or that may not learn what it names, gets nothing and costs no row.
    const approved = this.#approved(sub);
    const needs = approved?.needs ?? NOT_APPROVED;
    if (eventProblem(graph, sub.owner, spec, now, needs) !== null) return null;
    if (privateProblem(graph, sub.owner, event, now, needs) !== null) return null;
    let target: ExecutionTarget = runsOnMachine(spec.handler) ? "machine" : "edge-op";
    const debounceKey = policyKey(debounce, event.data);
    const throttleKey = policyKey(throttle, event.data);
    const open = (where: string, ...bindings: unknown[]) =>
      this.#sql
        .exec<DeliveryRow>(
          `SELECT * FROM deliveries WHERE subscription_id = ? AND subscription_version=? AND ${where} ORDER BY created_at`,
          sub.id,
          sub.version,
          ...bindings,
        )
        .toArray();
    const insert = (state: DeliveryState, nextAt: number | null, error: string | null) => {
      const id = crypto.randomUUID();
      const json = JSON.stringify(event);
      const written =
        exec(
          `INSERT INTO deliveries (id, subscription_id, event_source, event_id, event, state, next_at, start_by,
             causation_id, depth, concurrency_key, debounce_key, throttle_key, error, target, subscription_version, command_id, parent_execution_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (subscription_id, event_source, event_id) DO NOTHING`,
          id,
          sub.id,
          event.source,
          event.id,
          json,
          state,
          nextAt,
          target === "edge-fallback" || nextAt === null ? null : startBy(spec, Math.max(now, nextAt)),
          event.causationId,
          event.depth,
          keyOf(event.data, concurrency?.key),
          debounceKey,
          throttleKey,
          error,
          target,
          sub.version,
          cause.commandId,
          cause.parentExecutionId,
          after?.created_at ?? now,
          now,
        ).rowsWritten > 0;
      if (!written) return null;
      if (oneChance(spec))
        oweCheck(
          exec,
          id,
          event,
          spec.recipe?.name ?? spec.on,
          !writesCheck(graph, sub.owner, event.subject as CardId, now, needs),
          now,
        );
      this.#noteEnd(sub, id, json, state);
      return id;
    };
    // The inbox: a second publish of the same event reaches the subscriber once.
    const seen = this.#sql
      .exec(
        "SELECT 1 FROM deliveries WHERE subscription_id = ? AND event_source = ? AND event_id = ?",
        sub.id,
        event.source,
        event.id,
      )
      .toArray();
    if (seen.length > 0) return null;
    // The Job of a run ends too. Its own subscription never takes that, or each run would start the next one.
    const ended = event.type === "job.ended" ? runOfJob(event.id) : null;
    if (ended !== null && this.#row(ended.deliveryId)?.subscription_id === sub.id) return null;
    let nobody = false;
    // Whoever pushed sees at once that nothing builds this commit. Any other event is nothing to anybody.
    if (approved && !approved.stands)
      return oneChance(spec) ? insert("dropped", null, APPROVALS_ENDED) : null;
    if (missed(graph, sub, graph.cards.get(event.subject)))
      return insert("dead", null, missedFilesText([event.subject]));
    if (event.depth >= MAX_EVENT_DEPTH)
      return insert("dead", null, `Loop guard: the event is ${event.depth} handlers deep.`);
    if (target === "machine") {
      const authorized = authorizedPlaces(graph, sub.owner, spec, now, needs);
      // No machine may run it: a dead letter that says why, never a silent drop.
      if ("problem" in authorized) return insert("dead", null, authorized.problem);
      if (authorized.places.some((place) => isOnline(place))) {
        // One of them takes it.
      } else if (spec.fallback !== undefined) target = "edge-fallback";
      else if (after !== undefined) {
        // It waits, because the edit is no reason to lose the commit.
      } else if (oneChance(spec) && spec.catchUp !== true) nobody = true;
      else {
        // Every machine is offline. A run about one item waits for a machine, and every item gets its own. Any other
        // event is skipped, or keeps one run, of the newest event.
        const waits = namesItem(event.type);
        if (waits ? spec.catchUp === false : spec.catchUp !== true) return null;
        const [kept] = waits ? [] : open("target = 'machine' AND state = 'pending' AND attempt = 0");
        // Each commit shows its own run.
        if (kept !== undefined && oneChance(spec))
          exec(
            "UPDATE deliveries SET state = 'dropped', next_at = NULL, error = ?, updated_at = ? WHERE id = ?",
            `The newer event ${event.id} took its place.`,
            now,
            kept.id,
          );
        else if (kept !== undefined)
          return exec(
            `UPDATE deliveries SET event = ?, event_source = ?, event_id = ?, causation_id = ?, depth = ?,
               concurrency_key = ?, debounce_key = ?, throttle_key = ?, start_by = ?, command_id=?, parent_execution_id=?, updated_at = ?
             WHERE id = ? AND state = 'pending' AND attempt = 0`,
            JSON.stringify(event),
            event.source,
            event.id,
            event.causationId,
            event.depth,
            keyOf(event.data, concurrency?.key),
            debounceKey,
            throttleKey,
            spec.startTimeout === undefined ? null : now + spec.startTimeout,
            cause.commandId,
            cause.parentExecutionId,
            now,
            kept.id,
          ).rowsWritten > 0
            ? kept.id
            : null;
      }
    }
    if (throttle !== undefined) {
      const recent = this.#sql
        .exec(
          `SELECT 1 FROM deliveries WHERE subscription_id = ? AND throttle_key = ? AND subscription_version = ?
             AND created_at > ? AND state != 'dropped' LIMIT ?`,
          sub.id,
          throttleKey,
          sub.version,
          now - throttle.period,
          throttle.limit,
        )
        .toArray();
      if (recent.length >= throttle.limit) return null;
    }
    if (!this.#admits(exec, sub, event, keyOf(event.data, concurrency?.key), now)) return null;
    let nextAt = after?.created_at ?? now;
    if (debounce !== undefined) {
      // Only a delivery that never ran is superseded; a retry keeps its turn.
      exec(
        `UPDATE deliveries SET state = 'dropped', next_at = NULL, error = ?, updated_at = ?
         WHERE subscription_id = ? AND debounce_key = ? AND state = 'pending' AND attempt = 0 AND subscription_version = ?`,
        `Debounced by the newer event ${event.id}.`,
        now,
        sub.id,
        debounceKey,
        sub.version,
      );
      nextAt = now + debounce.period;
    }
    return nobody ? insert("failed", null, NOBODY_ONLINE) : insert("pending", nextAt, null);
  }

  /** Whether `drop` lets one more run in. `cancel-previous` makes room for it. `queue` counts only leases, at the claim. */
  #admits(exec: Exec, sub: Subscription, event: EventEnvelope, key: string | null, now: number): boolean {
    const concurrency = concurrencyOf(sub.spec);
    if (concurrency === undefined || concurrency.mode === "queue") return true;
    // The second condition lets SQLite use `deliveries_concurrency`. With no key at most `limit` runs are open.
    const running = this.#sql
      .exec<DeliveryRow>(
        `SELECT * FROM deliveries WHERE subscription_id = ? AND subscription_version = ? AND state IN ('pending', 'leased')
           AND ${key === "" ? "" : "concurrency_key != '' AND "}concurrency_key = ? ORDER BY created_at`,
        sub.id,
        sub.version,
        key,
      )
      .toArray();
    if (concurrency.mode === "drop") return running.length < (concurrency.limit ?? 1);
    for (const row of running)
      exec(
        `UPDATE deliveries SET state = 'canceled', ${stoppedBy(now)}, error = ?, attempts=?, updated_at = ?
         WHERE id = ? AND state = ? AND attempt = ?`,
        `Canceled by the newer event ${event.id}.`,
        this.#finish(exec, row, "stopping", now),
        now,
        row.id,
        row.state,
        row.attempt,
      );
    return true;
  }

  // ── Leases ─────────────────────────────────────────────────────────────────

  /** Whether the day's row budget is spent: then no new work starts, and leased work still ends. */
  budgetSpent(now: number): boolean {
    return this.#over(this.rowsToday(now) + 1);
  }

  /**
   * The subscriptions with a due run that `placeId` may take: one that waits for it, or for no machine. Most claims find
   * none, so this one look at what is due spares them the look at each subscription. Null with a longer backlog: then a
   * claim looks at all of them.
   */
  waiting(placeId: CardId, now: number): ReadonlySet<string> | null {
    const due = this.#sql
      .exec<{ sub: string; target: ExecutionTarget; place: CardId | null }>(
        `SELECT subscription_id AS sub, target, place_id AS place FROM deliveries
         WHERE state = 'pending' AND next_at <= ? LIMIT ?`,
        now,
        DUE_READ + 1,
      )
      .toArray();
    if (due.length > DUE_READ) return null;
    const onEdge = placeId === PLACE_EDGE_ID;
    return new Set(
      due
        .filter(
          ({ target, place }) => (target === "machine") !== onEdge && (place === null || place === placeId),
        )
        .map(({ sub }) => sub),
    );
  }

  /**
   * Leases the next due delivery that the machine `placeId` should run. It reads only the deliveries of the
   * subscriptions whose `runOn` names the machine, so a backlog of another machine never hides its own. Among the
   * machines on which the subscriber holds `events.run`, the first online one in priority order runs it;
   * `wait-for-place` keeps a delivery for its machine, and after a lost lease under `retry-elsewhere` or a "not here"
   * that machine runs it again only when no other can. With one chance (`oneChance`), it never does.
   * `concurrency` must have room. A subscriber that lost the event, or every
   * machine, makes the delivery dead. Each lease counts a new attempt, which is its fencing token. `place-edge` (the
   * Worker) claims the deliveries of `op` handlers this way, and no machine claims one. A machine that does not
   * `takesRuns` waits for its update or is about to get it. The lease of a command writes its Job in the same transaction.
   */
  claim(
    graph: Graph,
    placeId: CardId,
    now: number,
    isOnline: IsOnline,
    pinnedRecipes: boolean | "missing" = true,
    canRunRecipes: IsOnline = isOnline,
    takesRuns: IsOnline = isOnline,
    /**
     * Whether the people of a request still stand by it. Asked right before a start. Without it, nothing starts that
     * rests on approvals: the caller asks for that once nothing else is due, because it can take a moment.
     */
    holds?: Holds,
    waiting = this.waiting(placeId, now),
  ): {
    row: DeliveryRow;
    sub: Subscription;
    target: DeliveryTarget;
    execution: Execution;
    leaseUntil: number;
  } | null {
    if (waiting?.size === 0 || this.budgetSpent(now)) return null;
    const onEdge = placeId === PLACE_EDGE_ID;
    if (!onEdge && !takesRuns(placeId)) return null;
    const machinesOf = new Map<
      string,
      { readonly places: readonly CardId[] } | { readonly problem: string }
    >();
    const eligibleIds: string[] = [];
    for (const sub of this.allSubscriptions()) {
      if (waiting?.has(sub.id) === false) continue;
      if (sub.request !== undefined && !holds) continue;
      if (!onEdge && !runsOnMachine(sub.spec.handler)) continue;
      if (!onEdge && needsRuntime(sub.spec) && pinnedRecipes === false) continue;
      // A machine handler has fallback rows only while it has a fallback; the alarm ends one that lost it.
      if (onEdge && runsOnMachine(sub.spec.handler) && sub.spec.fallback === undefined) continue;
      if (!onEdge) {
        const resolved = resolveRunOn(graph, sub.spec.runOn, null, "without");
        if (!("places" in resolved) || !resolved.places.includes(placeId)) continue;
        if (this.isFull(sub, placeId)) continue;
      }
      const approved = this.#approved(sub);
      // `dropEnded` ends what waits.
      if (approved && !approved.stands) continue;
      const needs = approved?.needs ?? NOT_APPROVED;
      const problem = eventProblem(graph, sub.owner, sub.spec, now, needs);
      const machines =
        problem !== null
          ? { problem }
          : onEdge
            ? { places: [PLACE_EDGE_ID] }
            : authorizedPlaces(graph, sub.owner, sub.spec, now, needs);
      if (!onEdge && needsRuntime(sub.spec) && pinnedRecipes === "missing" && !("problem" in machines)) {
        if (!machines.places.includes(placeId)) continue;
        // Skip while another authorized machine is capable, unknown or offline; stop the delivery only when every
        // authorized machine is online and explicitly reported no recipe runtime.
        const noCapableMachine = machines.places.every(
          (place) => place === placeId || (isOnline(place) && !canRunRecipes(place)),
        );
        if (!noCapableMachine) continue;
        machinesOf.set(sub.id, { problem: NO_RECIPE_RUNTIME });
        eligibleIds.push(sub.id);
        continue;
      }
      machinesOf.set(sub.id, machines);
      // Include only subscriptions where this machine is authorized to run, or where no machine can run (so claim
      // still dead-letters revoked subscriptions). A subscription authorized only on other machines stays out of this
      // machine's query so its backlog cannot starve this machine.
      if ("problem" in machines || machines.places.includes(placeId)) eligibleIds.push(sub.id);
    }
    if (eligibleIds.length === 0) return null;
    const due = this.#dueRows(eligibleIds, placeId, now);
    const leasedOf = new Map<string, number>();
    const busyRuns = new Map<string, number>();
    for (let looked = 0; looked < MAX_LOOKED; looked++) {
      const row = due.next();
      if (row === null) return null;
      const sub = this.subscription(row.subscription_id);
      if (sub === null) continue;
      const machines = machinesOf.get(sub.id);
      if (machines === undefined) continue;
      if ("problem" in machines) {
        this.#end(row, "dead", machines.problem, now);
        continue;
      }
      if (!machines.places.includes(placeId)) continue;
      const target = targetOf(row, sub);
      if (!target || (target.kind === "machine") === onEdge) {
        this.#end(
          row,
          "dead",
          "The execution target no longer matches the subscription or trust policy.",
          now,
        );
        continue;
      }
      const rowEvent = JSON.parse(row.event) as EventEnvelope;
      const hidden = rowProblem(graph, sub, rowEvent, now, approvedOf(this.#sql, sub));
      if (hidden !== null) {
        this.#end(row, "dead", hidden, now);
        continue;
      }
      if (row.place_id === null) {
        const eligible = needsRuntime(sub.spec) ? canRunRecipes : isOnline;
        const online = machines.places.filter(
          (place) => place === placeId || (eligible(place) && takesRuns(place) && !this.isFull(sub, place)),
        );
        const once = oneChance(sub.spec);
        const had = once ? hadIt(row) : new Set([row.last_place_id]);
        const others = online.filter((place) => !had.has(place));
        if ((others.length > 0 || once ? others : online)[0] !== placeId) {
          // Without a machine to avoid, this is the answer for every such row. One that a machine gave back came before
          // them (`FIRST_IN_LINE`), or waits until those are gone.
          if (once ? had.size === 0 : row.last_place_id === null) due.skip(sub.id, null);
          continue;
        }
      }
      const limit = sub.spec.concurrency?.mode === "queue" ? (sub.spec.concurrency.limit ?? 1) : null;
      if (limit !== null) {
        const room = JSON.stringify([sub.id, row.concurrency_key, hasStarted(row, sub.spec)]);
        let busy = leasedOf.get(room);
        if (busy === undefined) {
          busy = this.#beside(row, sub.spec);
          leasedOf.set(room, busy);
        }
        if (busy >= limit) {
          // With no key every row waits for the same room.
          const skipped = (busyRuns.get(sub.id) ?? 0) + 1;
          busyRuns.set(sub.id, skipped);
          if (sub.spec.concurrency?.key === undefined || skipped >= MAX_BUSY) due.skip(sub.id);
          continue;
        }
      }
      if (sub.spec.files !== undefined && this.#writesTag(row, sub.spec)) continue;
      if (this.#stillStops(row, sub.spec)) continue;
      if (sub.request !== undefined && holds) {
        let stand: boolean;
        try {
          stand = holds(runsOn(sub), now);
        } catch (error) {
          // Nobody knows, so it waits for the next claim, and the approvals stay.
          console.error(`v3 approvals of subscription ${sub.id} not checked`, error);
          due.skip(sub.id);
          continue;
        }
        if (!stand) {
          this.#end(row, "dropped", APPROVALS_ENDED, now);
          continue;
        }
      }
      const leaseUntil = now + leaseMs(target.kind);
      const attempt: Attempt = {
        owner: placeId,
        authority: sub.owner,
        revision:
          target.kind === "machine" && target.handler.kind === "recipe" ? target.handler.revision : null,
        attempt: row.attempt + 1,
        startedAt: now,
        endedAt: null,
        state: "running",
        ...(target.kind === "edge-fallback" ||
        (target.kind === "machine" && (target.handler.kind === "command" || oneChance(sub.spec)))
          ? { log: "jobs.output" as const }
          : {}),
        ...(sub.spec.files === undefined ? {} : { publishes: true as const }),
      };
      const attempts = [...attemptsOf(row).slice(-69), attempt];
      let leased: DeliveryRow | undefined;
      const lease = (exec: Exec) => {
        // A started delivery has no `startTimeout` left: a retry or a snooze never drops.
        leased = exec(
          `UPDATE deliveries SET state = 'leased', attempt = attempt + 1, lease_until = ?, next_at = NULL,
               place_id = ?, last_place_id = NULL, start_by = NULL, attempts=?, receipt=NULL, checkpoint = ?, updated_at = ?
             WHERE id = ? AND state = 'pending' AND attempt = ? RETURNING *`,
          leaseUntil,
          placeId,
          JSON.stringify(attempts),
          // Other code may not understand what the last try kept.
          (attemptsOf(row).at(-1)?.revision ?? null) === attempt.revision ? row.checkpoint : null,
          now,
          row.id,
          row.attempt,
        ).rows[0] as DeliveryRow | undefined;
        if (leased === undefined || attempt.log === undefined) return;
        const cardId = graph.cards.has(rowEvent.subject) ? rowEvent.subject : null;
        this.#startJob(exec, sub, leased, placeId, cardId, now);
        if (target.kind === "edge-fallback") oweWorkflow(exec, row.id, rowEvent, target.workflow, now);
      };
      this.#atomic(() => this.#write(now, lease));
      if (leased !== undefined)
        return { row: leased, sub, target, execution: executionOf(leased, attempt), leaseUntil };
    }
    return null;
  }

  /**
   * The other runs with the `concurrency.key` of this one that have a room. With a `fallback`, a build that started keeps
   * its room until it ends, also while it waits for its next machine or its next round. Otherwise a newer commit could
   * build before an older one ends, and the older one would be the last. A build that started itself looks only at the
   * runs that go on, so two of them never wait for each other.
   */
  #beside(row: DeliveryRow, spec: SubscriptionSpec): number {
    const runs = (where: string) =>
      this.#sql
        .exec(
          `SELECT 1 FROM deliveries WHERE subscription_id = ? AND ${where} AND concurrency_key IS ?`,
          row.subscription_id,
          row.concurrency_key,
        )
        .toArray().length;
    // Whatever stops can still write, so it keeps its room until it is gone. An edit can have changed the key since.
    const stops = this.#sql
      .exec<{ event: string }>(
        `SELECT event FROM deliveries INDEXED BY deliveries_stopping WHERE ${STILL_STOPPING} AND subscription_id = ?`,
        row.subscription_id,
      )
      .toArray()
      .filter(
        ({ event }) =>
          keyOf((JSON.parse(event) as EventEnvelope).data, spec.concurrency?.key) === row.concurrency_key,
      ).length;
    return stops + runs("state = 'leased'") + (waitsForStarted(row, spec) ? runs(STARTED_AND_WAITS) : 0);
  }

  /**
   * Whether this machine has as many runs of this subscription as `concurrency.perMachine` allows. One that somebody
   * stopped counts until its machine says that it is gone.
   */
  isFull({ id, spec }: Subscription, placeId: CardId): boolean {
    const most = spec.concurrency?.perMachine;
    if (most === undefined) return false;
    const [row] = this.#sql
      .exec<{ runs: number }>(
        `SELECT (SELECT count(*) FROM deliveries INDEXED BY deliveries_queue
             WHERE subscription_id = ?1 AND state = 'leased' AND target = 'machine' AND place_id = ?2)
           + (SELECT count(*) FROM deliveries INDEXED BY deliveries_stopping
             WHERE ${STILL_STOPPING} AND subscription_id = ?1 AND target = 'machine' AND place_id = ?2) AS runs`,
        id,
        placeId,
      )
      .toArray();
    return row!.runs >= most;
  }

  /** Whether an older run still has the room of this one: its `queue` is full, or the release of its tag is taken. */
  #waitsForRoom(row: DeliveryRow, spec: SubscriptionSpec): boolean {
    const { concurrency, files } = spec;
    return (
      (concurrency?.mode === "queue" && this.#beside(row, spec) >= (concurrency.limit ?? 1)) ||
      (files !== undefined && this.#writesTag(row, spec)) ||
      this.#stillStops(row, spec)
    );
  }

  /** Whether a run of the same commit, which an edit stopped, may still go on. The end of its lease ends the wait. */
  #stillStops(row: DeliveryRow, spec: SubscriptionSpec): boolean {
    if (!oneChance(spec)) return false;
    return (
      this.#sql
        .exec(
          `SELECT 1 FROM deliveries INDEXED BY deliveries_stopping WHERE ${STILL_STOPPING} AND subscription_id = ?
             AND error = ? AND json_extract(event, '$.data') = json_extract(?, '$.data') LIMIT 1`,
          row.subscription_id,
          STARTS_AGAIN,
          row.event,
        )
        .toArray().length > 0
    );
  }

  /**
   * Whether another run of this tag may still write its release: it has its lease, or somebody stopped it and its machine
   * did not say yet that it is gone, or it started and waits (`#beside`). So a newer event and "Run again" both wait for it.
   */
  #writesTag(row: DeliveryRow, spec: SubscriptionSpec): boolean {
    // Each index holds only the runs that go on, so the ended ones of the week cost nothing.
    const one = (index: string, where: string) =>
      `SELECT 1 FROM deliveries INDEXED BY ${index} WHERE ${where} AND subscription_id = ?1 AND json_extract(event, '$.data.tag') = ?2`;
    return (
      this.#sql
        .exec(
          `${one("deliveries_lease", "state = 'leased'")} UNION ALL ${one("deliveries_stopping", STILL_STOPPING)}
           ${waitsForStarted(row, spec) ? `UNION ALL ${one("deliveries_queue", STARTED_AND_WAITS)}` : ""} LIMIT 1`,
          row.subscription_id,
          ((JSON.parse(row.event) as EventEnvelope).data as EventPayload<"github.tagged">).tag,
        )
        .toArray().length > 0
    );
  }

  /**
   * The due rows of these subscriptions that `placeId` may take, oldest first. Each subscription has one ordered range
   * of `deliveries_queue` for the rows of no machine and one for the rows of this machine. Pages start small, because
   * most claims take the first row.
   */
  #dueRows(subscriptionIds: readonly string[], placeId: CardId, now: number) {
    interface Range {
      readonly sub: string;
      readonly target: ExecutionTarget;
      readonly place: CardId | null;
      rows: DeliveryRow[];
      last: Pick<DeliveryRow, "next_at" | "created_at" | "id">;
      page: number;
    }
    const read = (range: Range) => {
      range.rows = this.#sql
        .exec<DeliveryRow>(
          `SELECT * FROM deliveries WHERE subscription_id = ? AND state = 'pending' AND target = ? AND place_id IS ?
             AND next_at <= ? AND (next_at, created_at, id) > (?, ?, ?) AND (start_by IS NULL OR start_by > ?)
           ORDER BY next_at, created_at, id LIMIT ?`,
          range.sub,
          range.target,
          range.place,
          now,
          range.last.next_at,
          range.last.created_at,
          range.last.id,
          now,
          range.page,
        )
        .toArray();
    };
    const targets: ExecutionTarget[] = placeId === PLACE_EDGE_ID ? ["edge-op", "edge-fallback"] : ["machine"];
    let ranges: Range[] = subscriptionIds.flatMap((sub) =>
      targets.flatMap((target) =>
        [null, placeId].map((place) => ({
          sub,
          target,
          place,
          rows: [],
          last: { next_at: -1, created_at: -1, id: "" },
          page: 1,
        })),
      ),
    );
    ranges.forEach(read);
    const before = (one: DeliveryRow, two: DeliveryRow) =>
      one.next_at! - two.next_at! ||
      one.created_at - two.created_at ||
      (one.subscription_id + one.id < two.subscription_id + two.id ? -1 : 1);
    return {
      next: (): DeliveryRow | null => {
        ranges = ranges.filter(({ rows }) => rows.length > 0);
        if (ranges.length === 0) return null;
        const first = ranges.reduce((best, range) =>
          before(range.rows[0]!, best.rows[0]!) < 0 ? range : best,
        );
        const row = first.rows.shift()!;
        if (first.rows.length === 0) {
          first.last = row;
          first.page = Math.min(first.page * 8, 50);
          read(first);
        }
        return row;
      },
      /** Leaves out the other rows of a subscription, or only those of `place`. */
      skip: (sub: string, place?: CardId | null) => {
        ranges = ranges.filter(
          (range) => range.sub !== sub || (place !== undefined && range.place !== place),
        );
      },
    };
  }

  /** Ends an open delivery as `state`, only while it is in the state and attempt that the caller read. */
  #end(
    row: DeliveryRow,
    state: Exclude<DeliveryState, "pending" | "leased">,
    error: string | null,
    now: number,
    execution: Execution["state"] = "stopping",
    how: JobEnd = {},
  ): boolean {
    let changed = false;
    this.#write(now, (exec) => {
      changed =
        exec(
          `UPDATE deliveries SET state = ?, ${execution === "stopping" ? stoppedBy(now) : "lease_until = NULL, next_at = NULL"}, error = ?, attempts=?, updated_at = ?
           WHERE id = ? AND state = ? AND attempt = ? RETURNING id`,
          state,
          error,
          this.#finish(exec, row, execution, now, how),
          now,
          row.id,
          row.state,
          row.attempt,
        ).rows.length > 0;
    });
    if (changed) this.#noteEnd(this.subscription(row.subscription_id), row.id, row.event, state);
    return changed;
  }

  /**
   * Extends a lease and keeps a checkpoint, only for the attempt that holds it: a stale or late heartbeat is `fenced`
   * and changes nothing. A subscriber that lost its rule ends the delivery as dead here, so a revoked Wire stops a
   * running handler at its next heartbeat. While more than half of the lease is left and there is no checkpoint, it
   * writes nothing: the 30 s keepalive of a daemon costs a row only once a minute.
   */
  heartbeat(
    graph: Graph,
    placeId: CardId,
    lease: {
      readonly deliveryId: string;
      readonly attempt: number;
      readonly checkpoint?: unknown;
      readonly gettingCode?: boolean;
    },
    now: number,
  ): "ok" | "fenced" | "canceled" {
    const row = this.#row(lease.deliveryId);
    if (row === null || row.attempt !== lease.attempt || row.place_id !== placeId) return "fenced";
    if (row.state === "canceled") return "canceled";
    if (row.state !== "leased" || row.lease_until === null || row.lease_until <= now) return "fenced";
    const sub = this.subscription(row.subscription_id);
    const problem =
      sub === null || !targetOf(row, sub)
        ? "The subscription is gone."
        : this.problemOf(graph, sub, row, now, placeId);
    if (problem !== null) return this.#end(row, "dead", problem, now) ? "canceled" : "fenced";
    const attempts = attemptsOf(row);
    const last = attempts.at(-1);
    const { gettingCode = last?.gettingCode === true } = lease;
    const step = last !== undefined && gettingCode !== (last.gettingCode === true);
    if (step) {
      const { gettingCode: _before, ...rest } = last;
      attempts[attempts.length - 1] = { ...rest, ...(gettingCode && { gettingCode }) };
    }
    if (
      !step &&
      lease.checkpoint === undefined &&
      row.lease_until !== null &&
      row.lease_until - now > leaseMs(row.target) / 2
    )
      return "ok";
    let changed = false;
    this.#write(now, (exec) => {
      changed =
        exec(
          `UPDATE deliveries SET lease_until = ?, checkpoint = COALESCE(?, checkpoint), attempts = COALESCE(?, attempts),
             updated_at = ?
           WHERE id = ? AND state = 'leased' AND attempt = ? AND place_id = ? RETURNING id`,
          now + leaseMs(row.target),
          lease.checkpoint === undefined ? null : JSON.stringify(lease.checkpoint),
          step ? JSON.stringify(attempts) : null,
          now,
          row.id,
          lease.attempt,
          placeId,
        ).rows.length > 0;
      if (changed && step) exec("UPDATE commit_checks SET due = 0 WHERE run = ?", row.id);
    });
    return changed ? "ok" : "fenced";
  }

  /** Ends a lease with how its run ended, only for the attempt that holds it; else `fenced`. */
  complete(
    placeId: CardId,
    lease: { readonly deliveryId: string; readonly attempt: number; readonly checkpoint?: unknown },
    end: RunEnd,
    now: number,
  ): "ok" | "fenced" {
    const row = this.#row(lease.deliveryId);
    const receipt = JSON.stringify(end);
    // The same end again, whose answer got lost. The machine may not hold the run any more.
    if (
      row !== null &&
      row.state !== "leased" &&
      row.receipt === receipt &&
      row.attempt === lease.attempt &&
      attemptsOf(row).at(-1)?.owner === placeId
    )
      return "ok";
    if (row === null || row.attempt !== lease.attempt || row.place_id !== placeId) return "fenced";
    const how: JobEnd =
      end._tag === "exited"
        ? { code: end.code, signal: end.signal, why: end.why }
        : { why: end._tag === "not-started" ? end.shown : undefined };
    if (row.state !== "leased") {
      // A stop may have raced an ordinary exit, including an edge op that cannot be interrupted.
      // Record what the owner observed without accepting a checkpoint, scheduling a retry or changing the delivery.
      if (attemptsOf(row).at(-1)?.state === "stopping")
        this.#observeExit(
          row,
          end._tag === "exited"
            ? end.code === 0 && attemptsOf(row).at(-1)?.publishes !== true
              ? "succeeded"
              : "canceled"
            : end._tag === "ack"
              ? "succeeded"
              : end._tag === "term"
                ? "failed"
                : end._tag === "not-started"
                  ? "canceled"
                  : end._tag,
          now,
          how,
        );
      return "fenced";
    }
    if (row.lease_until === null || row.lease_until <= now) return "fenced";
    const sub = this.subscription(row.subscription_id);
    if (sub === null || !targetOf(row, sub)) return "fenced";
    const next = afterRun(row, sub.spec, end, now);
    const checkpoint = lease.checkpoint === undefined ? row.checkpoint : JSON.stringify(lease.checkpoint);
    let changed = false;
    this.#write(now, (exec) => {
      changed =
        exec(
          `UPDATE deliveries SET state = ?, lease_until = NULL, next_at = ?, snoozes = ?, checkpoint = ?, error = ?, receipt=?, attempts=?,
             place_id = ?, last_place_id = ?, start_by = ?, updated_at = ?
           WHERE id = ? AND state = 'leased' AND attempt = ? AND place_id = ? RETURNING id`,
          next.state,
          next.nextAt ?? null,
          row.snoozes + (next.execution === "snooze" ? 1 : 0),
          checkpoint,
          next.error,
          receipt,
          this.#finish(exec, row, next.execution, now, {
            ...how,
            ...(next.reason === undefined ? {} : { reason: next.reason }),
            ...(next.givenBack === true ? { notHere: true } : {}),
          }),
          next.givenBack === true ? null : placeId,
          next.givenBack === true ? placeId : null,
          next.givenBack === true && sub.spec.fallback !== undefined ? startBy(sub.spec, now) : null,
          now,
          row.id,
          lease.attempt,
          placeId,
        ).rows.length > 0;
    });
    if (changed) this.#noteEnd(sub, row.id, row.event, next.state);
    return changed ? "ok" : "fenced";
  }

  /**
   * The delivery and subscription of a lease that `placeId` holds at `now`, or null: the lease is fenced, also when it
   * ran out and the alarm has not swept it yet.
   */
  held(
    placeId: CardId,
    lease: { readonly deliveryId: string; readonly attempt: number },
    now: number,
  ): { readonly row: DeliveryRow; readonly sub: Subscription } | null {
    const row = this.#row(lease.deliveryId);
    if (
      row === null ||
      row.state !== "leased" ||
      row.attempt !== lease.attempt ||
      row.place_id !== placeId ||
      row.lease_until === null ||
      row.lease_until <= now
    )
      return null;
    const sub = this.subscription(row.subscription_id);
    return sub === null || !targetOf(row, sub) ? null : { row, sub };
  }

  /**
   * The upload that `placeId` may download for the attempt that it holds at `now`. Null: it holds none, or its event
   * has no file. A `problem`: the subscriber lost it, and the next heartbeat ends the run.
   */
  file(
    graph: Graph,
    placeId: CardId,
    lease: { readonly deliveryId: string; readonly attempt: number },
    now: number,
  ): { readonly siteId: CardId; readonly uploadId: string } | { readonly problem: string } | null {
    const held = this.held(placeId, lease, now);
    if (held === null || held.row.target !== "machine") return null;
    const event = JSON.parse(held.row.event) as EventEnvelope;
    if (!namesUpload(event.type)) return null;
    const problem = this.problemOf(graph, held.sub, held.row, now, placeId);
    if (problem !== null) return { problem };
    return {
      siteId: event.subject as CardId,
      uploadId: (event.data as EventPayload<"site.uploaded">).uploadId,
    };
  }

  /** Ends the attempt of `placeId` because the page has no such upload any more. Its handler never started. */
  dropFile(
    placeId: CardId,
    lease: { readonly deliveryId: string; readonly attempt: number },
    now: number,
  ): boolean {
    const held = this.held(placeId, lease, now);
    return held !== null && this.#end(held.row, "dropped", UPLOAD_DELETED, now, "canceled");
  }

  /** A stop request fences work immediately. Only the owner can confirm process exit. */
  stopped(
    placeId: CardId,
    lease: { readonly deliveryId: string; readonly attempt: number },
    now: number,
  ): "ok" | "fenced" {
    const row = this.#row(lease.deliveryId);
    if (!row || row.place_id !== placeId || row.attempt !== lease.attempt) return "fenced";
    const last = attemptsOf(row).at(-1);
    if (last?.state === "canceled") return "ok";
    if (last?.state !== "stopping") return "fenced";
    this.#observeExit(row, "canceled", now);
    return "ok";
  }

  #observeExit(
    row: DeliveryRow,
    state: "succeeded" | "failed" | "canceled" | "retry" | "snooze",
    now: number,
    how: JobEnd = {},
  ) {
    this.#write(now, (exec) =>
      exec(
        "UPDATE deliveries SET attempts=?, next_at=NULL, updated_at=? WHERE id=? AND attempt=? AND place_id=?",
        this.#finish(exec, row, state, now, how),
        now,
        row.id,
        row.attempt,
        row.place_id,
      ),
    );
  }

  /**
   * The machine reports that the process of a Job is gone. `leased`: it still holds the run, so `deliveries.complete` or
   * the end of the lease says how the run ended, never the process alone. `ended`: the run was stopping, and it ends here
   * together with its Job. null: no delivery knows this Job. After exit 0, a run with `files` still writes its release, so
   * that is no end, also while it is stopping.
   */
  exited(jobId: string, how: JobEnd, now: number): "leased" | "ended" | null {
    if (this.leasedJob(jobId)) return "leased";
    const run = runOfJob(jobId);
    const row = run === null ? null : this.#row(run.deliveryId);
    const last = row === null ? undefined : attemptsOf(row).at(-1);
    if (row === null || row.attempt !== run?.attempt || last?.state !== "stopping") return null;
    if (how.code === 0 && last.publishes === true) return "leased";
    this.#observeExit(row, how.code === 0 ? "succeeded" : "canceled", now, how);
    return "ended";
  }

  /** The build that this Job is a run of, so that something else can start after it failed. Empty for any other Job. */
  buildOf(jobId: string): Partial<EventPayload<"job.ended">> {
    const row = this.#row(runOfJob(jobId)?.deliveryId ?? "");
    const event = row && (JSON.parse(row.event) as EventEnvelope);
    if (!event || !namesCommit(event.type)) return {};
    const name = this.subscription(row.subscription_id)?.spec.recipe?.name;
    const { sha, about } = commitOf(event);
    return { sha, ...about, ...(name === undefined ? {} : { name }) };
  }

  /** Whether this Job is a run whose lease its machine still holds. */
  leasedJob(jobId: string): boolean {
    const run = runOfJob(jobId);
    const row = run === null ? null : this.#row(run.deliveryId);
    return row?.state === "leased" && row.attempt === run?.attempt;
  }

  /**
   * Ends each run that had its chances and that no machine is left for: every machine of `runOn` had it, or is offline.
   * With `catchUp`, it waits for one that is offline. GitHub Actions takes one with a fallback.
   */
  endStranded(now: number, graph: () => Graph, isOnline: IsOnline): void {
    for (const sub of this.allSubscriptions()) {
      if (!oneChance(sub.spec)) continue;
      const rows = this.#sql
        .exec<DeliveryRow>(
          `SELECT * FROM deliveries WHERE subscription_id = ? AND state = 'pending' AND target = 'machine'
             AND place_id IS NULL AND next_at = ${FIRST_IN_LINE} LIMIT 200`,
          sub.id,
        )
        .toArray();
      if (rows.length === 0) continue;
      const machines = authorizedPlaces(graph(), sub.owner, sub.spec, now, approvedOf(this.#sql, sub));
      for (const row of rows) {
        const had = hadIt(row);
        const left = "problem" in machines ? [] : machines.places.filter((place) => !had.has(place));
        if (left.some((place) => sub.spec.catchUp === true || isOnline(place))) continue;
        if (sub.spec.fallback !== undefined) {
          this.#write(now, (exec) => this.#toGitHub(exec, row, now));
          continue;
        }
        // An edit gave it each machine anew, so it waits as one that never started.
        if (had.size === 0 && left.length > 0) continue;
        const offline = left.map((place) => ` ${place} is offline.`).join("");
        this.#end(row, "failed", `No machine is left that can run it. ${row.error ?? ""}${offline}`, now);
      }
    }
  }

  /** Gives a run that no machine started to GitHub Actions. `place-edge` claims it, as it claims an op. */
  #toGitHub(exec: Exec, row: Pick<DeliveryRow, "id" | "attempt">, now: number) {
    exec(
      // One that started keeps its place before the runs that did not.
      `UPDATE deliveries SET target = 'edge-fallback', place_id = NULL, last_place_id = NULL, start_by = NULL,
         next_at = CASE WHEN attempt > 0 THEN ${FIRST_IN_LINE} ELSE ? END, updated_at = ?
       WHERE id = ? AND state = 'pending' AND attempt = ?`,
      now,
      now,
      row.id,
      row.attempt,
    );
  }

  /**
   * GitHub Actions says how the run ended that it has. `built`: its workflow got a machine. Without one the Job is no
   * failed build, so nothing starts that repairs those.
   */
  endWorkflow(
    id: string,
    state: "succeeded" | "failed" | "canceled",
    error: string | null,
    now: number,
    built = true,
  ) {
    const row = this.#row(id);
    if (row?.state !== "leased" || row.target !== "edge-fallback") return;
    // Why no machine built it stays, also when the workflow passed.
    const said = [row.error, error].filter((each) => each !== null).join(" ") || null;
    this.#end(row, state, said, now, state, built ? {} : NO_MACHINE);
  }

  /**
   * GitHub had no machine free for the run that it has, so one more round starts: each machine of `runOn` gets its one
   * chance again (`attempt_base`), and `endStranded` or `start_by` gives the run to GitHub after them. One transaction
   * also writes the round down, so a stop of the object neither loses nor doubles it.
   */
  nextRound(id: string, now: number): boolean {
    const row = this.#row(id);
    const sub = row && this.subscription(row.subscription_id);
    if (row?.state !== "leased" || row.target !== "edge-fallback" || !sub || !targetOf(row, sub))
      return false;
    let changed = false;
    const giveBack = (exec: Exec) => {
      changed =
        exec(
          `UPDATE deliveries SET state = 'pending', target = 'machine', attempt_base = attempt, snoozes = 0, lease_until = NULL,
             next_at = ${FIRST_IN_LINE}, start_by = ?, place_id = NULL, last_place_id = NULL, error = NULL, attempts = ?,
             updated_at = ? WHERE id = ? AND state = 'leased' AND target = 'edge-fallback' AND attempt = ? RETURNING id`,
          startBy(sub.spec, now),
          this.#finish(exec, row, "retry", now, NO_MACHINE),
          now,
          row.id,
          row.attempt,
        ).rows.length > 0;
      if (changed) nextRound(this.#sql, exec, row.id, row.attempt);
    };
    this.#atomic(() => this.#write(now, giveBack));
    return changed;
  }

  // ── Offline triggers ───────────────────────────────────────────────────────

  /**
   * The offline triggers of a machine (`events` of `/connect`): each subscription with `offline: true`, a `command`
   * handler and a `local` event, about cards of this machine, whose subscriber holds it now on this machine with no
   * passkey and no Ask, as the grant table of the machine does. The daemon runs them while kitshn is unreachable,
   * until the Wires that give the subscriber the trigger end (`until`).
   */
  offlineTriggers(graph: Graph, placeId: CardId, now: number): OfflineTrigger[] {
    const cards = [...graph.cards.values()].filter((card) => machinePlace(card) === placeId);
    // The times at which a Wire ends, the only times at which the rule of a subscriber can turn to refuse.
    const ends = [
      ...new Set([...graph.wires.values()].flatMap((wire) => (wire.endsAt === null ? [] : [wire.endsAt]))),
    ]
      .filter((at) => at > now)
      .toSorted((a, b) => a - b);
    const triggers: OfflineTrigger[] = [];
    for (const sub of this.allSubscriptions()) {
      const { spec } = sub;
      if (spec.offline !== true || spec.handler.kind !== "command" || EventRegistry[spec.on].local !== true)
        continue;
      const subjects = cards.filter((card) => isSubject(graph, spec, card.id)).map((card) => card.id);
      if (
        subjects.length === 0 ||
        subscriberProblem(graph, sub.owner, spec, now, NOT_APPROVED, placeId) !== null
      )
        continue;
      const until = triggerUntil(
        ends,
        (at) => subscriberProblem(graph, sub.owner, spec, at, NOT_APPROVED, placeId) !== null,
      );
      if (until !== null && until <= now) continue;
      triggers.push({
        subscriptionId: triggerId(sub),
        on: spec.on,
        subjects,
        ...(spec.where.match === undefined ? {} : { match: spec.where.match }),
        run: spec.handler.run,
        maxAttempts: spec.retry?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
        timeoutMs: spec.timeout ?? DEFAULT_HANDLER_TIMEOUT_MS,
        until,
      });
    }
    return triggers;
  }

  /**
   * Records the runs of the offline triggers of `placeId` as final deliveries, once per subscription and event (the
   * inbox), so the publish of the same event that follows the report delivers it no more. A run is `refused` unless it
   * is an offline trigger of this machine now: its subscription takes the event, the event is `local` and about a card
   * of this machine that the subject covers and that `match` takes, `runOn` still names the machine, and the
   * subscriber still holds it there (a run after its Wire went is not recorded). The failures of one report push each
   * subscriber once per subscription. Throws `EventError` when the runs would pass the day's row budget, so the daemon
   * keeps them for later.
   */
  report(graph: Graph, placeId: CardId, runs: readonly ReportedRun[], now: number): ReportResult[] {
    if (this.#over(this.rowsToday(now) + runs.length * ROWS_PER_DELIVERY))
      throw new EventError(
        "budget",
        // A daemon before 4.17 knows this refusal by the words "event rows of today".
        `kitshn wrote its ${this.#budget()} event rows of today (UTC), so it records no offline run until midnight UTC.`,
      );
    const results: ReportResult[] = [];
    const mark = this.#ended.length;
    this.#atomic(() =>
      this.#write(now, (exec) => {
        for (const run of runs) results.push(this.#record(exec, graph, placeId, run, now));
      }),
    );
    // A machine that was offline long may report many runs of one trigger: its subscriber hears of them once,
    // preferring a failure over a success so `notify: "always"` never hides a failure in the same batch.
    const bySub = new Map<string, EndedDelivery>();
    for (const ended of this.#ended.slice(mark)) {
      const prev = bySub.get(ended.subscriptionId);
      if (prev === undefined || (prev.state === "succeeded" && ended.state !== "succeeded"))
        bySub.set(ended.subscriptionId, ended);
    }
    this.#ended = [...this.#ended.slice(0, mark), ...bySub.values()];
    return results;
  }

  #record(exec: Exec, graph: Graph, placeId: CardId, run: ReportedRun, now: number): ReportResult {
    const sub = this.allSubscriptions().find((each) => triggerId(each) === run.subscriptionId);
    if (sub === undefined || !this.#reportable(graph, placeId, sub, run.event, now)) return "refused";
    // A cached subscription whose row a delete trigger took: the insert would break its foreign key.
    if (
      this.#sql
        .exec(
          "SELECT 1 FROM event_subscriptions WHERE id = ? AND version = ? AND retired_at IS NULL",
          sub.id,
          sub.version,
        )
        .toArray().length === 0
    ) {
      this.invalidate();
      return "refused";
    }
    const event: EventEnvelope = {
      ...run.event,
      source: `place:${placeId}`,
      v: BUILT_IN_EVENTS[run.event.type].version,
      causationId: null,
      depth: 0,
    };
    const id = crypto.randomUUID();
    const json = JSON.stringify(event);
    const state = run.ok ? "succeeded" : "failed";
    const written =
      exec(
        `INSERT INTO deliveries (id, subscription_id, event_source, event_id, event, state, attempt, place_id, depth,
           concurrency_key, error, subscription_version, attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (subscription_id, event_source, event_id) DO NOTHING`,
        id,
        sub.id,
        event.source,
        event.id,
        json,
        state,
        run.attempts,
        placeId,
        keyOf(event.data, concurrencyOf(sub.spec)?.key),
        run.ok ? null : (run.error ?? "The offline run failed."),
        sub.version,
        JSON.stringify([
          {
            attempt: run.attempts,
            owner: placeId,
            authority: sub.owner,
            revision: null,
            startedAt: Math.min(run.ranAt, now),
            endedAt: now,
            state,
          },
        ]),
        Math.min(run.ranAt, now),
        now,
      ).rowsWritten > 0;
    if (!written) return "duplicate";
    this.#noteEnd(sub, id, json, state);
    return "recorded";
  }

  #reportable(
    graph: Graph,
    placeId: CardId,
    sub: Subscription,
    event: ReportedRun["event"],
    now: number,
  ): boolean {
    const { spec } = sub;
    if (spec.offline !== true || spec.handler.kind !== "command" || event.type !== spec.on) return false;
    if (EventRegistry[event.type].local !== true) return false;
    const subject = graph.cards.get(event.subject as CardId);
    if (subject === undefined || machinePlace(subject) !== placeId || !isSubject(graph, spec, subject.id))
      return false;
    try {
      decodeEventPayload(event.type, event.data);
    } catch {
      return false;
    }
    if (!speaksOfItself(event.type, subject.id, event.data, placeId) || !matches(spec, event.data))
      return false;
    const resolved = resolveRunOn(graph, spec.runOn, null, "without");
    if (!("places" in resolved) || !resolved.places.includes(placeId)) return false;
    return subscriberProblem(graph, sub.owner, spec, now, NOT_APPROVED, placeId) === null;
  }

  // ── The alarm ──────────────────────────────────────────────────────────────

  /**
   * The alarm step: ends the leases that ran out (`onLost`), drops pending rows past `startTimeout`, ends a delivery
   * that waits for a machine that is gone or that `runOn` no longer names, and deletes final rows older than a week.
   * Each write keeps the fencing check, so a lease that a heartbeat extended meanwhile stays. `graph` is read only when
   * a delivery waits for a machine.
   */
  tick(
    now: number,
    graph: () => Graph,
  ): { readonly lost: number; readonly dropped: number; readonly orphaned: number; readonly pruned: number } {
    return sampleSql(this.#sql, "alarm.deliveries", (sql) => this.#maintain(sql, now, graph));
  }

  #maintain(sql: SqlStorage, now: number, graph: () => Graph) {
    const lost = sql
      .exec<DeliveryRow>(
        "SELECT * FROM deliveries WHERE state = 'leased' AND lease_until <= ? LIMIT 200",
        now,
      )
      .toArray();
    const stale = sql
      .exec<DeliveryRow>("SELECT * FROM deliveries WHERE state = 'pending' AND start_by <= ? LIMIT 200", now)
      .toArray();
    const stopped = sql
      .exec<DeliveryRow>(`SELECT * FROM deliveries WHERE ${STILL_STOPPING} AND next_at <= ? LIMIT 200`, now)
      .toArray();
    const orphaned = this.#endOrphans(sql, now, graph);
    let pruned = 0;
    const settle = (exec: Exec) => {
      for (const row of lost) {
        const sub = this.subscription(row.subscription_id);
        const onLost = row.target === "machine" ? (sub?.spec.onLost ?? "wait-for-place") : "fail";
        const maxAttempts = sub?.spec.retry?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
        const outOfAttempts = row.attempt - row.attempt_base - row.snoozes >= maxAttempts;
        const [state, placeId, lastPlaceId, error]: [DeliveryState, string | null, string | null, string] =
          row.target === "machine" && sub !== null && oneChance(sub.spec)
            ? ["pending", null, row.place_id, givenBack(row, "did not answer for 2 minutes")]
            : onLost === "fail" || outOfAttempts
              ? [
                  "failed",
                  row.place_id,
                  null,
                  row.target === "edge-fallback"
                    ? "GitHub Actions never said how it ended."
                    : `The lease on ${row.place_id} ran out${outOfAttempts ? " on the last attempt" : ""}.`,
                ]
              : onLost === "retry-elsewhere"
                ? [
                    "pending",
                    null,
                    row.place_id,
                    `The lease on ${row.place_id} ran out; another machine runs it first.`,
                  ]
                : [
                    "pending",
                    row.place_id,
                    null,
                    `The lease on ${row.place_id} ran out; it waits for that machine.`,
                  ];
        const changed =
          exec(
            `UPDATE deliveries SET state = ?, lease_until = NULL, next_at = ?, place_id = ?, last_place_id = ?, error = ?, attempts=?,
                 start_by = ?, updated_at = ?
               WHERE id = ? AND state = 'leased' AND attempt = ? AND lease_until <= ? RETURNING id`,
            state,
            state !== "pending"
              ? null
              : placeId === null && sub !== null && oneChance(sub.spec)
                ? FIRST_IN_LINE
                : now,
            placeId,
            lastPlaceId,
            error,
            this.#finish(exec, row, "lost", now),
            state === "pending" && sub?.spec.fallback !== undefined ? startBy(sub.spec, now) : null,
            now,
            row.id,
            row.attempt,
            now,
          ).rows.length > 0;
        if (changed) this.#noteEnd(sub, row.id, row.event, state);
      }
      for (const row of stopped)
        exec(
          "UPDATE deliveries SET attempts=?, next_at=NULL, updated_at=? WHERE id=? AND attempt=?",
          this.#finish(exec, row, "canceled", now),
          now,
          row.id,
          row.attempt,
        );
      for (const row of stale) {
        const spec = this.subscription(row.subscription_id)?.spec;
        // The time does not run while an older run has its room. Each look costs a write, so not one each second.
        if (spec?.fallback !== undefined && this.#waitsForRoom(row, spec))
          exec(
            "UPDATE deliveries SET start_by = max(?, ?) WHERE id = ?",
            startBy(spec, now),
            now + 60_000,
            row.id,
          );
        else if (spec?.fallback !== undefined) this.#toGitHub(exec, row, now);
        else
          exec(
            `UPDATE deliveries SET state = ?, next_at = NULL, error = ?, updated_at = ?
             WHERE id = ? AND state = 'pending' AND attempt = ?`,
            // A commit without its build is no success, also not by silence.
            spec !== undefined && oneChance(spec) ? "failed" : "dropped",
            tookTooLong(spec),
            now,
            row.id,
            row.attempt,
          );
      }
      pruned = exec(
        `DELETE FROM deliveries WHERE id IN (
             SELECT id FROM deliveries WHERE state NOT IN ('pending', 'leased') AND updated_at < ? LIMIT ${PRUNE_BATCH})
           RETURNING id`,
        now - DELIVERIES_KEPT_MS,
      ).rows.length;
      // An ended subscription goes with its last run.
      if (pruned > 0)
        exec(`DELETE FROM event_subscriptions WHERE id IN (SELECT id FROM event_subscriptions s WHERE retired_at IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM deliveries WHERE subscription_id=s.id) LIMIT ${PRUNE_BATCH})`);
    };
    this.#atomic(() => this.#write(now, settle, sql));
    return { lost: lost.length, dropped: stale.length, orphaned, pruned };
  }

  /**
   * Ends what waits for a machine or a right that is gone. The answer is the same for every waiting row of a
   * subscription and a machine, so it reads the rows only when it ends them.
   */
  #endOrphans(sql: SqlStorage, now: number, graph: () => Graph): number {
    const pending = <T extends Record<string, SqlStorageValue>>(
      what: string,
      rest: string,
      ...bindings: string[]
    ) => sql.exec<T>(`SELECT ${what} FROM deliveries WHERE state = 'pending' ${rest}`, ...bindings).toArray();
    if (pending("1", "LIMIT 1").length === 0) return 0;
    const current = graph();
    let ended = 0;
    const end = (error: string, where: string, ...bindings: string[]) => {
      for (const row of pending<DeliveryRow>("*", `AND subscription_id = ? ${where} LIMIT 200`, ...bindings))
        if (this.#end(row, "dead", error, now)) ended += 1;
    };
    for (const sub of this.allSubscriptions()) {
      if (pending("1", "AND subscription_id = ? LIMIT 1", sub.id).length === 0) continue;
      const approved = approvedOf(sql, sub);
      const problem = eventProblem(current, sub.owner, sub.spec, now, approved);
      if (problem !== null) {
        end(problem, "", sub.id);
        continue;
      }
      // A fallback row runs in kitshn: it needs only the event, never a machine.
      if (!runsOnMachine(sub.spec.handler)) continue;
      const machines = authorizedPlaces(current, sub.owner, sub.spec, now, approved);
      if ("problem" in machines) {
        end(machines.problem, "AND target = 'machine'", sub.id);
        continue;
      }
      const held = "AND target = 'machine' AND place_id";
      for (let place = ""; ;) {
        const [next] = pending<{ place_id: string }>(
          "place_id",
          `AND subscription_id = ? ${held} > ? ORDER BY place_id LIMIT 1`,
          sub.id,
          place,
        );
        if (next === undefined) break;
        place = next.place_id;
        if (!current.cards.has(place as CardId))
          end(`The machine ${place} that it waits for is gone.`, `${held} = ?`, sub.id, place);
        else if (!machines.places.includes(place as CardId))
          end(
            `The subscriber no longer holds events.run on ${place}, or runOn no longer names it.`,
            `${held} = ?`,
            sub.id,
            place,
          );
      }
    }
    return ended;
  }

  /**
   * The next time the alarm has work: a lease that runs out, a pending row past its `startTimeout`, or a pending row
   * whose `next_at` (a retry, a snooze or a debounce) comes. A row that is due already waits for a machine to claim it,
   * so it never makes the alarm spin.
   */
  nextDue(now: number): number | null {
    const [row] = this.#sql
      .exec<{ at: number | null }>(
        `SELECT min(at) AS at FROM (
           SELECT min(lease_until) AS at FROM deliveries WHERE state = 'leased'
           UNION ALL SELECT min(next_at) FROM deliveries WHERE state = 'pending' AND next_at > ?
           UNION ALL SELECT min(next_at) FROM deliveries WHERE ${STILL_STOPPING}
           UNION ALL SELECT min(start_by) FROM deliveries WHERE state = 'pending' AND start_by IS NOT NULL)`,
        now,
      )
      .toArray();
    const at = row?.at ?? null;
    if (!this.budgetSpent(now)) return at;
    const reset = budgetReset(now);
    if (at !== null && at <= reset) return at;
    return this.#sql
      .exec("SELECT 1 FROM deliveries WHERE state='pending' AND next_at<=? LIMIT 1", reset)
      .toArray().length > 0
      ? reset
      : at;
  }

  /**
   * The machines that may have a due delivery now, for `deliveries.wake`: the machine that a due row waits for, or each
   * machine of `runOn` for a row that no machine holds. A wake too many costs that daemon one empty claim. `graph` is
   * read only when some row is due.
   */
  wakePlaces(now: number, graph: () => Graph): Set<CardId> {
    const places = new Set<CardId>();
    if (this.budgetSpent(now)) return places;
    const due = (where: string, ...bindings: (string | number | null)[]) =>
      this.#sql
        .exec(
          `SELECT 1 FROM deliveries WHERE state = 'pending' AND next_at <= ? ${where} LIMIT 1`,
          now,
          ...bindings,
        )
        .toArray().length > 0;
    if (!due("")) return places;
    const current = graph();
    for (const sub of this.allSubscriptions()) {
      if (!runsOnMachine(sub.spec.handler)) continue;
      const resolved = resolveRunOn(current, sub.spec.runOn, null, "without");
      if (!("places" in resolved)) continue;
      const waitsFor = (place: CardId | null) =>
        due(
          `AND subscription_id = ? AND target = 'machine' AND place_id IS ? AND (start_by IS NULL OR start_by > ?)`,
          sub.id,
          place,
          now,
        );
      const any = waitsFor(null);
      for (const place of resolved.places)
        if (any || (!places.has(place) && waitsFor(place))) places.add(place);
    }
    return places;
  }

  /**
   * The runs that wait because every machine that may take them is offline, for the map of `viewer`: those that
   * `deliveries.list` shows them. Only about cards and machines that they see (`shows`), so a hidden machine tells
   * nothing, not even that something waits for it. It reads one row while nothing waits, else at most `WAITING_READ`.
   */
  waitingRuns(
    sql: SqlStorage,
    graph: Graph,
    viewer: MemberId,
    now: number,
    isOnline: IsOnline,
    shows: (cardId: CardId) => boolean,
  ): RunsWait[] {
    const due = "state = 'pending' AND next_at <= ?";
    if (sql.exec(`SELECT 1 FROM deliveries WHERE ${due} LIMIT 1`, now).toArray().length === 0) return [];
    const found = new Map<string, RunsWait>();
    let left = WAITING_READ;
    const manages = (sub: Subscription) =>
      sub.owner === viewer ||
      ruleProblem(
        graph,
        viewer,
        [{ ...subjectTarget(sub.spec), level: "control", op: "deliveries.list" }],
        now,
        NOT_APPROVED,
      ) === null;
    for (const sub of this.allSubscriptions()) {
      if (left === 0) break;
      if (!runsOnMachine(sub.spec.handler) || !manages(sub)) continue;
      const authorized = authorizedPlaces(graph, sub.owner, sub.spec, now, approvedOf(sql, sub));
      if ("problem" in authorized) continue;
      const away = authorized.places.filter((place) => !isOnline(place));
      // A row with no machine waits for any of them, a row with one for that one.
      const waits: [place: CardId | null, machines: readonly CardId[]][] = away.map((place) => [
        place,
        [place],
      ]);
      if (away.length === authorized.places.length) waits.unshift([null, away]);
      for (const [place, machines] of waits) {
        if (left === 0 || !machines.every(shows)) continue;
        const rows = sql
          .exec<{ event: string; created_at: number }>(
            `SELECT event, created_at FROM deliveries
             WHERE subscription_id = ? AND target = 'machine' AND place_id IS ? AND ${due} ORDER BY next_at LIMIT ?`,
            sub.id,
            place,
            now,
            left,
          )
          .toArray();
        left -= rows.length;
        for (const row of rows) {
          const event = JSON.parse(row.event) as EventEnvelope;
          const cardId = event.subject as CardId;
          if (!shows(cardId) || !showsEvent(graph, viewer, event, now, false)) continue;
          const key = JSON.stringify([cardId, machines]);
          const before = found.get(key) ?? { cardId, machines, count: 0, since: row.created_at };
          found.set(key, {
            ...before,
            count: before.count + 1,
            since: Math.min(before.since, row.created_at),
          });
        }
      }
    }
    // The rest was not read, so each number is a lower bound.
    return [...found.values()].map((each) => (left === 0 ? { ...each, more: true } : each));
  }

  // ── Reads and owner actions ────────────────────────────────────────────────

  #row(id: string): DeliveryRow | null {
    return this.#sql.exec<DeliveryRow>("SELECT * FROM deliveries WHERE id = ?", id).toArray()[0] ?? null;
  }

  delivery(id: string): { readonly row: DeliveryRow; readonly view: DeliveryView } | null {
    const row = this.#row(id);
    return row === null ? null : { row, view: toView(row) };
  }

  deliveries(
    subscriptionIds: readonly string[],
    filter: { readonly state?: DeliveryState; readonly limit: number },
  ): DeliveryView[] {
    // Few runs are open, and `deliveries_queue` finds them. The others come newest first from `deliveries_newest`. The
    // "+" keeps SQLite from the wrong one.
    const { state, limit } = filter;
    const open = state !== undefined && OPEN_RUNS.has(state);
    const which = open ? "state = ?" : NEWEST_FIRST + (state === undefined ? "" : " AND +state = ?");
    return subscriptionIds
      .flatMap((id) =>
        this.#sql
          .exec<DeliveryRow>(
            `SELECT * FROM deliveries WHERE subscription_id = ? AND ${which} ORDER BY created_at DESC, id LIMIT ?`,
            id,
            ...(state === undefined ? [] : [state]),
            limit,
          )
          .toArray(),
      )
      .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1))
      .slice(0, limit)
      .map(toView);
  }

  /**
   * Runs a delivery that failed, died, was canceled or dropped once more, with fresh attempts. The attempt count stays,
   * so an old lease stays fenced. A delivery that succeeded runs no more.
   */
  replay(id: string, now: number): boolean {
    const row = this.#row(id);
    if (row === null || !REPLAYABLE.has(row.state) || attemptsOf(row).at(-1)?.state === "stopping")
      return false;
    const sub = this.subscription(row.subscription_id);
    if (!sub || !targetOf(row, sub)) return false;
    let changed = false;
    this.#write(now, (exec) => {
      changed =
        exec(
          `UPDATE deliveries SET state = 'pending', next_at = ?, receipt=NULL, attempt_base = attempt, snoozes = 0, place_id = NULL, last_place_id = NULL,
             start_by = ?, error = NULL, updated_at = ?
           WHERE id = ? AND state = ? AND attempt = ? RETURNING id`,
          now,
          sub?.spec.startTimeout === undefined ? null : now + sub.spec.startTimeout,
          now,
          id,
          row.state,
          row.attempt,
        ).rows.length > 0;
    });
    return changed;
  }

  /**
   * Builds the commit of a run that ended once more. The same event reaches its subscription again under the id `key`, so
   * the build is a run of its own, with its own check, log and workflow, and a second call with this `key` starts none.
   * Answers the id of the new run.
   */
  again(graph: Graph, id: string, key: string, now: number, isOnline: IsOnline): string {
    const refuse = (why: string) => new EventError("invalid", why);
    const row = this.#row(id);
    const sub = row === null ? null : this.subscription(row.subscription_id);
    if (row === null || sub === null) throw refuse(`The subscription of delivery ${id} is gone.`);
    if (row.state === "pending" || row.state === "leased")
      throw refuse(`Delivery ${id} is ${row.state}; only one that ended runs again.`);
    if (attemptsOf(row).at(-1)?.state === "stopping")
      throw refuse(`Delivery ${id} still stops. Try again when it ended.`);
    const event = { ...(JSON.parse(row.event) as EventEnvelope), id: key };
    if (!oneChance(sub.spec) || startsNothing(sub.spec.handler, event) || !matches(sub.spec, event.data))
      throw refuse(`The subscription of delivery ${id} no longer takes its event.`);
    const approved = approvedOf(this.#sql, sub);
    const problem =
      eventProblem(graph, sub.owner, sub.spec, now, approved) ?? rowProblem(graph, sub, event, now, approved);
    if (problem !== null) throw refuse(problem);
    const cause = { commandId: null, parentExecutionId: null };
    let run = null as string | null;
    this.#atomic(() =>
      this.#write(now, (exec) => {
        run = this.#deliver(exec, graph, sub, event, now, isOnline, cause, { again: true });
      }),
    );
    if (run === null) throw refuse(`Delivery ${id} runs again already, or another run goes on.`);
    return run;
  }

  /** Counts the rows that the check of a commit wrote. */
  count(now: number, rows: number): void {
    this.#spend(now, rows);
  }

  /** Cancels an open delivery. A running handler gets `canceled` at its next heartbeat. */
  cancel(id: string, now: number, reason: string): boolean {
    const row = this.#row(id);
    if (row === null || (row.state !== "pending" && row.state !== "leased")) return false;
    let changed = false;
    this.#write(now, (exec) => {
      changed =
        exec(
          `UPDATE deliveries SET state = 'canceled', ${stoppedBy(now)}, error = ?, attempts=?, updated_at = ?
           WHERE id = ? AND state = ? AND attempt = ? RETURNING id`,
          reason,
          this.#finish(exec, row, "stopping", now),
          now,
          id,
          row.state,
          row.attempt,
        ).rows.length > 0;
    });
    return changed;
  }

  /** A delivery's depth, for the loop guard of an event that its handler publishes. */
  depthOf(
    id: string,
  ): { readonly depth: number; readonly placeId: string | null; readonly state: DeliveryState } | null {
    const row = this.#row(id);
    return row === null ? null : { depth: row.depth, placeId: row.place_id, state: row.state };
  }

  /** The Sites among `cards` whose new files start nothing, for whoever manages the handler of their Room. */
  missedFiles(graph: Graph, viewer: MemberId, now: number, cards: readonly Card[]): CardId[] {
    const manages = ({ owner, spec }: Subscription) =>
      owner === viewer ||
      ruleProblem(
        graph,
        viewer,
        [{ ...subjectTarget(spec), level: "control", op: "deliveries.list" }],
        now,
        NOT_APPROVED,
      ) === null;
    return cards
      .filter((card) => this.allSubscriptions().some((sub) => missed(graph, sub, card) && manages(sub)))
      .map(({ id }) => id);
  }

  /**
   * The event types that the daemon of `placeId` should report: the events that a machine publishes (`place.*`,
   * `service.crashed`, `app.event`) about a card that it runs, which some subscription takes. Any other event costs it no call.
   */
  subscribedEvents(graph: Graph, placeId: CardId): EventType[] {
    const cards = [...graph.cards.values()].filter((card) => machinePlace(card) === placeId);
    const types = new Set<EventType>();
    for (const [type, subs] of this.#subscriptions())
      if (
        subs.some((sub) =>
          cards.some(
            // One that gets no file still needs the event, which then says why.
            (card) =>
              fromMachine(type, card) && (isSubject(graph, sub.spec, card.id) || missed(graph, sub, card)),
          ),
        )
      )
        types.add(type);
    return [...types].toSorted();
  }
}
