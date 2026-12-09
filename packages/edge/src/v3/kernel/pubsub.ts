// Typed events, subscriptions and deliveries in the Durable Object (docs/v3/architecture.md section 1.6). The kernel
// routes plain data: a publish writes one `deliveries` row per subscription that takes the event (none when nobody
// subscribes), and a machine leases a row, runs its handler as a Job, and ends the lease. No paid Queue or Workflow
// (K-004). Every write carries the fencing token `attempt`, so a late heartbeat of a lost lease never revives it.
import {
  BUILT_IN_EVENTS,
  EVENT_TYPES,
  MAX_EVENT_DEPTH,
  SubscriptionSpecSchema,
  cardTarget,
  eventOpName,
  evaluateRule,
  isEventType,
  machinePlace,
  roomTarget,
  type CardId,
  type DeliveryState,
  type DeliveryView,
  type EventEnvelope,
  type EventType,
  type Graph,
  type Handler,
  type MemberId,
  type Outcome,
  type Requirement,
  type RoomId,
  type SubscriptionSpec,
  type Target,
} from "@kitshn/core";
import { Schema } from "effect";
import * as store from "../db/store.ts";
import { resolveRunOn } from "./placement.ts";

/** A lease lasts 2 minutes; the daemon heartbeats on its 30 s `/connect` keepalive. */
export const LEASE_MS = 120_000;
export const DEFAULT_MAX_ATTEMPTS = 4;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 60 * 60_000;
/** Final deliveries stay a week for `deliveries.list` and `deliveries.replay`, then the alarm deletes them. */
export const DELIVERIES_KEPT_MS = 7 * 24 * 60 * 60_000;
const PRUNE_BATCH = 500;
/**
 * The rows that the event engine may write per UTC day. Cloudflare's free plan allows 100,000 rows written per day
 * for the whole account, and the rest of kitshn needs its share, so events stop at half of it. A row written is a row
 * of a table or of an index: `cursor.rowsWritten` counts both, and the engine adds up that real count (`spend`).
 */
export const EVENT_ROWS_PER_DAY = 50_000;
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
  readonly createdAt: number;
  readonly updatedAt: number;
}

type DeliveryRow = {
  id: string;
  subscription_id: string;
  event_source: string;
  event_id: string;
  event: string;
  state: DeliveryState;
  attempt: number;
  snoozes: number;
  place_id: string | null;
  lease_until: number | null;
  next_at: number | null;
  start_by: number | null;
  checkpoint: string | null;
  causation_id: string | null;
  depth: number;
  concurrency_key: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
};

/** An expected refusal of the engine, with the code of the `/op` answer. */
export class EventError extends Error {
  constructor(
    readonly code: "invalid" | "refused" | "not-found" | "paused",
    message: string,
  ) {
    super(message);
  }
}

/** Whether a machine is online now. The engine never leases a delivery to an offline one. */
export type IsOnline = (placeId: CardId) => boolean;

export const subjectTarget = (spec: SubscriptionSpec): Target =>
  typeof spec.where.subject === "string"
    ? cardTarget(spec.where.subject as CardId)
    : roomTarget(spec.where.subject.room as RoomId);

const runsOnMachine = (handler: Handler) => handler.kind === "command" || handler.kind === "recipe";

/** The value of one payload field as a key of `concurrency`, `debounce` or `throttle`; one key for every event without it. */
const keyOf = (data: unknown, field: string | undefined): string =>
  field === undefined || typeof data !== "object" || data === null
    ? ""
    : JSON.stringify((data as Record<string, unknown>)[field] ?? null);

/** Exponential backoff of a retry: 30 s, 1 min, 2 min, ... at most 1 hour. */
export const backoffMs = (spent: number) =>
  Math.min(RETRY_BASE_MS * 2 ** Math.max(0, spent - 1), RETRY_MAX_MS);

const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

/**
 * The rule of a subscriber, checked when it subscribes and again at every delivery with no passkey (a delivery has no
 * session to prove one) and no Ask (nobody waits to approve it): `event:<type>` at the level of the event on its
 * subject, and `exec.run` on each machine that may run a machine handler. `places` narrows that check to the machine
 * of a lease. Null when it holds, else what it lacks.
 */
export function subscriberProblem(
  graph: Graph,
  owner: MemberId,
  spec: SubscriptionSpec,
  now: number,
  places?: readonly CardId[],
): string | null {
  const subject = subjectTarget(spec);
  const exists =
    subject.targetKind === "card" ? graph.cards.has(subject.targetId) : graph.rooms.has(subject.targetId);
  if (!exists) return `The subject ${subject.targetKind} ${subject.targetId} is gone.`;
  if (!graph.members.has(owner)) return `The subscriber ${owner} is gone.`;
  const requirements: Requirement[] = [
    { ...subject, level: BUILT_IN_EVENTS[spec.on].level, op: eventOpName(spec.on) },
  ];
  if (spec.handler.kind === "recipe")
    requirements.push({
      ...cardTarget(spec.handler.repo as CardId),
      level: "view",
      op: eventOpName(spec.on),
    });
  let machines = places;
  if (machines === undefined && runsOnMachine(spec.handler)) {
    const resolved = resolveRunOn(graph, spec.runOn, null);
    if ("problem" in resolved) return `runOn: ${resolved.problem}`;
    machines = resolved.places;
  }
  for (const place of machines ?? [])
    requirements.push({ ...cardTarget(place), level: "control", op: "exec.run" });
  if (requirements.some((need) => need.targetKind === "card" && !graph.cards.has(need.targetId)))
    return "A card that the subscription needs is gone.";
  const verdict = evaluateRule(graph, { caller: owner, passkey: false, requirements }, now);
  if (verdict.verdict === "run") return null;
  const lacks = verdict.verdict === "refuse" && verdict.reason === "missing" ? verdict.missing : [];
  const what = lacks.map(
    ({ requirement }) => `${requirement.op} on ${requirement.targetKind} ${requirement.targetId}`,
  );
  return `The subscriber lacks ${what.join(", ") || "a Wire that runs at once"}.`;
}

/** Why a spec cannot be stored, or null: the shape rules that the schema cannot say. */
export function specProblem(spec: SubscriptionSpec): string | null {
  const fields = new Set(Object.keys(BUILT_IN_EVENTS[spec.on].payload.fields));
  const named = [
    ...Object.keys(spec.where.match ?? {}),
    spec.concurrency?.key,
    spec.debounce?.key,
    spec.throttle?.key,
  ].filter((field): field is string => field !== undefined);
  const unknown = named.find((field) => !fields.has(field));
  if (unknown !== undefined) return `${spec.on} has no payload field ${unknown}.`;
  if (runsOnMachine(spec.handler) && spec.runOn === undefined)
    return `A ${spec.handler.kind} handler needs runOn: the machines that may run it.`;
  if (!runsOnMachine(spec.handler) && spec.runOn !== undefined)
    return "An op handler runs in kitshn itself and takes no runOn.";
  if (!runsOnMachine(spec.handler) && (spec.onLost !== undefined || spec.catchUp !== undefined))
    return "onLost and catchUp are for a handler on a machine.";
  return null;
}

/** Whether the card is the subject of the spec: the card itself, or a card of its Room or of a Folder of it. */
function isSubject(graph: Graph, spec: SubscriptionSpec, cardId: CardId): boolean {
  const subject = spec.where.subject;
  if (typeof subject === "string") return subject === cardId;
  const card = graph.cards.get(cardId);
  if (card === undefined) return false;
  return card.roomId === subject.room || graph.rooms.get(card.roomId)?.parentRoomId === subject.room;
}

const matches = (spec: SubscriptionSpec, data: unknown) =>
  Object.entries(spec.where.match ?? {}).every(
    ([field, value]) =>
      typeof data === "object" && data !== null && (data as Record<string, unknown>)[field] === value,
  );

const toView = (row: DeliveryRow): DeliveryView => ({
  id: row.id,
  subscriptionId: row.subscription_id,
  event: JSON.parse(row.event) as EventEnvelope,
  state: row.state,
  attempt: row.attempt,
  placeId: row.place_id as CardId | null,
  nextAt: row.next_at,
  leaseUntil: row.lease_until,
  error: row.error,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/** One write of the engine: the rows that it returned and the rows that it wrote, indexes included. */
type Exec = (
  query: string,
  ...bindings: unknown[]
) => { readonly rows: readonly Record<string, SqlStorageValue>[]; readonly rowsWritten: number };

export type PublishResult = { readonly deliveries: number; readonly skipped: number };

/**
 * The engine of one Durable Object. It keeps the subscriptions in memory, so a publish that nobody subscribes to reads
 * and writes nothing; every write of a subscription drops that cache.
 */
export class EventEngine {
  #byType: Map<EventType, Subscription[]> | null = null;
  readonly #storage: Pick<DurableObjectStorage, "sql" | "transactionSync">;

  constructor(storage: Pick<DurableObjectStorage, "sql" | "transactionSync">) {
    this.#storage = storage;
  }

  get #sql() {
    return this.#storage.sql;
  }

  /** Drops the cache of subscriptions; the next read loads them again. */
  invalidate(): void {
    this.#byType = null;
  }

  #subscriptions(): Map<EventType, Subscription[]> {
    if (this.#byType !== null) return this.#byType;
    const byType = new Map<EventType, Subscription[]>(EVENT_TYPES.map((type) => [type, []]));
    for (const row of this.#sql.exec<{
      id: string;
      owner: string;
      spec: string;
      created_at: number;
      updated_at: number;
    }>("SELECT id, owner, spec, created_at, updated_at FROM event_subscriptions ORDER BY created_at, id")) {
      const spec = decodeSpec(row.spec);
      byType.get(spec.on)!.push({
        id: row.id,
        owner: row.owner as MemberId,
        spec,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      });
    }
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

  // ── The daily row budget ───────────────────────────────────────────────────

  /** The rows that the engine wrote today (UTC). */
  rowsToday(now: number): number {
    return Number(store.getMeta(this.#sql, `${BUDGET_PREFIX}${utcDay(now)}`) ?? 0);
  }

  /** Counts rows written, and drops the counts of earlier days. */
  #spend(now: number, rows: number): void {
    if (rows <= 0) return;
    const key = `${BUDGET_PREFIX}${utcDay(now)}`;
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
  #write(now: number, write: (exec: Exec) => void): void {
    let rows = 0;
    write((query, ...bindings) => {
      const cursor = this.#sql.exec(query, ...bindings);
      // A cursor runs as it is read: read it to the end before its count.
      const read = cursor.toArray();
      rows += cursor.rowsWritten;
      return { rows: read, rowsWritten: cursor.rowsWritten };
    });
    this.#spend(now, rows);
  }

  // ── Subscriptions ──────────────────────────────────────────────────────────

  putSubscription(id: string, owner: MemberId, spec: SubscriptionSpec, now: number, created: number): void {
    const subject = subjectTarget(spec);
    this.#write(now, (exec) =>
      exec(
        `INSERT INTO event_subscriptions (id, owner, event_type, subject_kind, subject_id, spec, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET owner = excluded.owner, event_type = excluded.event_type,
           subject_kind = excluded.subject_kind, subject_id = excluded.subject_id, spec = excluded.spec,
           updated_at = excluded.updated_at`,
        id,
        owner,
        spec.on,
        subject.targetKind,
        subject.targetId,
        encodeSpec(spec),
        created,
        now,
      ),
    );
    this.invalidate();
  }

  deleteSubscription(id: string, now: number): void {
    // Its deliveries go with it (ON DELETE CASCADE); a running handler learns it at its next heartbeat.
    this.#write(now, (exec) => exec("DELETE FROM event_subscriptions WHERE id = ?", id));
    this.invalidate();
  }

  // ── Publish ────────────────────────────────────────────────────────────────

  /**
   * Writes one delivery for each subscription that takes the event and whose subscriber still holds it. With no such
   * subscription it reads nothing from SQLite and writes nothing. Throws `EventError` when the day's budget is spent,
   * so the fan-out stops before Cloudflare's limit, never in the middle of it.
   */
  publish(graph: Graph, event: EventEnvelope, now: number, isOnline: IsOnline): PublishResult {
    if (!isEventType(event.type)) throw new EventError("invalid", `No event type ${event.type}.`);
    const taking = this.#subscriptions()
      .get(event.type)!
      .filter((sub) => isSubject(graph, sub.spec, event.subject) && matches(sub.spec, event.data));
    if (taking.length === 0) return { deliveries: 0, skipped: 0 };
    if (this.rowsToday(now) + taking.length * ROWS_PER_DELIVERY > EVENT_ROWS_PER_DAY) {
      console.error(
        JSON.stringify({
          event: "v3-event-budget",
          type: event.type,
          used: this.rowsToday(now),
          limit: EVENT_ROWS_PER_DAY,
        }),
      );
      throw new EventError(
        "refused",
        `kitshn wrote its ${EVENT_ROWS_PER_DAY} event rows of today (UTC), so it delivers no event until midnight UTC.`,
      );
    }
    let deliveries = 0;
    let skipped = 0;
    this.#storage.transactionSync(() =>
      this.#write(now, (exec) => {
        for (const sub of taking) {
          const written = this.#deliver(exec, graph, sub, event, now, isOnline);
          if (written) deliveries += 1;
          else skipped += 1;
        }
      }),
    );
    return { deliveries, skipped };
  }

  /** One subscription takes one event: the policies decide whether a row is written. Returns whether one was. */
  #deliver(
    exec: Exec,
    graph: Graph,
    sub: Subscription,
    event: EventEnvelope,
    now: number,
    isOnline: IsOnline,
  ): boolean {
    const { spec } = sub;
    // A subscriber that lost its Wires gets nothing, and costs no row.
    if (subscriberProblem(graph, sub.owner, spec, now) !== null) return false;
    const open = (where: string, ...bindings: unknown[]) =>
      this.#sql
        .exec<DeliveryRow>(
          `SELECT * FROM deliveries WHERE subscription_id = ? AND ${where} ORDER BY created_at`,
          sub.id,
          ...bindings,
        )
        .toArray();
    const insert = (state: DeliveryState, nextAt: number | null, error: string | null) =>
      exec(
        `INSERT INTO deliveries (id, subscription_id, event_source, event_id, event, state, next_at, start_by,
           causation_id, depth, concurrency_key, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (subscription_id, event_source, event_id) DO NOTHING`,
        crypto.randomUUID(),
        sub.id,
        event.source,
        event.id,
        JSON.stringify(event),
        state,
        nextAt,
        spec.startTimeout === undefined || state !== "pending" ? null : now + spec.startTimeout,
        event.causationId,
        event.depth,
        keyOf(event.data, spec.concurrency?.key),
        error,
        now,
        now,
      ).rowsWritten > 0;
    // The inbox: a second publish of the same event reaches the subscriber once.
    const seen = this.#sql
      .exec(
        "SELECT 1 FROM deliveries WHERE subscription_id = ? AND event_source = ? AND event_id = ?",
        sub.id,
        event.source,
        event.id,
      )
      .toArray();
    if (seen.length > 0) return false;
    // The loop guard: a chain of handlers that publish stops here, as a dead letter that the owner can replay.
    if (event.depth >= MAX_EVENT_DEPTH)
      return insert("dead", null, `Loop guard: the event is ${event.depth} handlers deep.`);
    if (runsOnMachine(spec.handler)) {
      const resolved = resolveRunOn(graph, spec.runOn, null);
      const online = "places" in resolved && resolved.places.some((place) => isOnline(place));
      if (!online) {
        // Every machine is offline: skip, or keep one run for when one comes back.
        if (spec.catchUp !== true) return false;
        if (open("state = 'pending' AND attempt = 0").length > 0) return false;
      }
    }
    if (spec.throttle !== undefined) {
      const key = keyOf(event.data, spec.throttle.key);
      const recent = open("created_at > ? AND state != 'dropped'", now - spec.throttle.period).filter(
        (row) => keyOf(JSON.parse(row.event).data, spec.throttle!.key) === key,
      );
      if (recent.length >= spec.throttle.limit) return false;
    }
    const concurrency = spec.concurrency;
    if (concurrency !== undefined) {
      const key = keyOf(event.data, concurrency.key);
      const running = open("state IN ('pending', 'leased') AND concurrency_key = ?", key);
      if (concurrency.mode === "drop" && running.length >= (concurrency.limit ?? 1)) return false;
      if (concurrency.mode === "cancel-previous")
        for (const row of running)
          exec(
            `UPDATE deliveries SET state = 'canceled', lease_until = NULL, next_at = NULL, error = ?, updated_at = ?
             WHERE id = ? AND state = ? AND attempt = ?`,
            `Canceled by the newer event ${event.id}.`,
            now,
            row.id,
            row.state,
            row.attempt,
          );
    }
    let nextAt = now;
    if (spec.debounce !== undefined) {
      const key = keyOf(event.data, spec.debounce.key);
      for (const row of open("state = 'pending'"))
        if (keyOf(JSON.parse(row.event).data, spec.debounce.key) === key)
          exec(
            `UPDATE deliveries SET state = 'dropped', next_at = NULL, error = ?, updated_at = ?
             WHERE id = ? AND state = 'pending' AND attempt = ?`,
            `Debounced by the newer event ${event.id}.`,
            now,
            row.id,
            row.attempt,
          );
      nextAt = now + spec.debounce.period;
    }
    return insert("pending", nextAt, null);
  }

  // ── Leases ─────────────────────────────────────────────────────────────────

  /**
   * Leases the next due delivery that the machine `placeId` should run: its subscription runs on a machine, `runOn`
   * names it as the first online machine, `wait-for-place` waits for no other machine, and `concurrency` has room.
   * The subscriber's rule runs again here; a subscriber that lost it makes the delivery dead. Each lease counts a new
   * attempt, which is its fencing token.
   */
  claim(
    graph: Graph,
    placeId: CardId,
    now: number,
    isOnline: IsOnline,
  ): { row: DeliveryRow; sub: Subscription; leaseUntil: number } | null {
    const due = this.#sql
      .exec<DeliveryRow>(
        `SELECT * FROM deliveries WHERE state = 'pending' AND next_at <= ? AND (start_by IS NULL OR start_by > ?)
           AND (place_id IS NULL OR place_id = ?)
         ORDER BY next_at, created_at, subscription_id LIMIT 50`,
        now,
        now,
        placeId,
      )
      .toArray();
    for (const row of due) {
      const sub = this.subscription(row.subscription_id);
      if (sub === null || !runsOnMachine(sub.spec.handler)) continue;
      const resolved = resolveRunOn(graph, sub.spec.runOn, null);
      if ("problem" in resolved) continue;
      // `wait-for-place` pins the row to its machine; else the first online machine in priority order runs it.
      const first = row.place_id ?? resolved.places.find((place) => place === placeId || isOnline(place));
      if (first !== placeId || !resolved.places.includes(placeId)) continue;
      const limit = sub.spec.concurrency?.mode === "queue" ? (sub.spec.concurrency.limit ?? 1) : null;
      if (limit !== null) {
        const [busy] = this.#sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM deliveries WHERE subscription_id = ? AND state = 'leased' AND concurrency_key IS ?",
            sub.id,
            row.concurrency_key,
          )
          .toArray();
        if ((busy?.n ?? 0) >= limit) continue;
      }
      const problem = subscriberProblem(graph, sub.owner, sub.spec, now, [placeId]);
      if (problem !== null) {
        this.#write(now, (exec) =>
          exec(
            `UPDATE deliveries SET state = 'dead', next_at = NULL, error = ?, updated_at = ?
             WHERE id = ? AND state = 'pending' AND attempt = ?`,
            problem,
            now,
            row.id,
            row.attempt,
          ),
        );
        continue;
      }
      const leaseUntil = now + LEASE_MS;
      let leased: DeliveryRow | undefined;
      this.#write(now, (exec) => {
        leased = exec(
          `UPDATE deliveries SET state = 'leased', attempt = attempt + 1, lease_until = ?, next_at = NULL,
             place_id = ?, updated_at = ?
           WHERE id = ? AND state = 'pending' AND attempt = ? RETURNING *`,
          leaseUntil,
          placeId,
          now,
          row.id,
          row.attempt,
        ).rows[0] as DeliveryRow | undefined;
      });
      if (leased !== undefined) return { row: leased, sub, leaseUntil };
    }
    return null;
  }

  /**
   * Extends a lease and keeps a checkpoint, only for the attempt that holds it: a stale or late heartbeat is `fenced`
   * and changes nothing. A subscriber that lost its rule ends the delivery as dead here, so a revoked Wire stops a
   * running handler at its next heartbeat.
   */
  heartbeat(
    graph: Graph,
    placeId: CardId,
    lease: { readonly deliveryId: string; readonly attempt: number; readonly checkpoint?: unknown },
    now: number,
  ): "ok" | "fenced" | "canceled" {
    const row = this.#row(lease.deliveryId);
    if (row === null || row.attempt !== lease.attempt || row.place_id !== placeId) return "fenced";
    if (row.state === "canceled") return "canceled";
    if (row.state !== "leased") return "fenced";
    const sub = this.subscription(row.subscription_id);
    const problem =
      sub === null
        ? "The subscription is gone."
        : subscriberProblem(graph, sub.owner, sub.spec, now, [placeId]);
    let changed = false;
    this.#write(now, (exec) => {
      changed =
        problem === null
          ? exec(
              `UPDATE deliveries SET lease_until = ?, checkpoint = COALESCE(?, checkpoint), updated_at = ?
               WHERE id = ? AND state = 'leased' AND attempt = ? AND place_id = ? RETURNING id`,
              now + LEASE_MS,
              lease.checkpoint === undefined ? null : JSON.stringify(lease.checkpoint),
              now,
              row.id,
              lease.attempt,
              placeId,
            ).rows.length > 0
          : exec(
              `UPDATE deliveries SET state = 'dead', lease_until = NULL, error = ?, updated_at = ?
               WHERE id = ? AND state = 'leased' AND attempt = ? AND place_id = ? RETURNING id`,
              problem,
              now,
              row.id,
              lease.attempt,
              placeId,
            ).rows.length > 0;
    });
    if (!changed) return "fenced";
    return problem === null ? "ok" : "canceled";
  }

  /** Ends a lease with the handler's outcome, only for the attempt that holds it; else `fenced`. */
  complete(
    placeId: CardId,
    lease: { readonly deliveryId: string; readonly attempt: number; readonly checkpoint?: unknown },
    outcome: Outcome,
    now: number,
  ): "ok" | "fenced" {
    const row = this.#row(lease.deliveryId);
    if (row === null || row.state !== "leased" || row.attempt !== lease.attempt || row.place_id !== placeId)
      return "fenced";
    const sub = this.subscription(row.subscription_id);
    const maxAttempts = sub?.spec.retry?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const spent = row.attempt - row.snoozes;
    const checkpoint = lease.checkpoint === undefined ? row.checkpoint : JSON.stringify(lease.checkpoint);
    const [state, nextAt, snoozes, error]: [DeliveryState, number | null, number, string | null] =
      outcome._tag === "ack"
        ? ["succeeded", null, row.snoozes, null]
        : outcome._tag === "term"
          ? ["dead", null, row.snoozes, outcome.reason]
          : outcome._tag === "snooze"
            ? ["pending", now + outcome.delay, row.snoozes + 1, null]
            : spent >= maxAttempts
              ? ["failed", null, row.snoozes, `Failed after ${spent} attempts.`]
              : [
                  "pending",
                  now + (outcome.delay ?? backoffMs(spent)),
                  row.snoozes,
                  "The handler asked to retry.",
                ];
    let changed = false;
    this.#write(now, (exec) => {
      changed =
        exec(
          `UPDATE deliveries SET state = ?, lease_until = NULL, next_at = ?, snoozes = ?, checkpoint = ?, error = ?,
             updated_at = ?
           WHERE id = ? AND state = 'leased' AND attempt = ? AND place_id = ? RETURNING id`,
          state,
          nextAt,
          snoozes,
          checkpoint,
          error,
          now,
          row.id,
          lease.attempt,
          placeId,
        ).rows.length > 0;
    });
    return changed ? "ok" : "fenced";
  }

  // ── The alarm ──────────────────────────────────────────────────────────────

  /**
   * The alarm step: ends the leases that ran out (`onLost`), drops pending rows past `startTimeout`, and deletes
   * final rows older than a week. Each write keeps the fencing check, so a lease that a heartbeat extended meanwhile
   * stays.
   */
  tick(now: number): { readonly lost: number; readonly dropped: number; readonly pruned: number } {
    const sql = this.#sql;
    const lost = sql
      .exec<DeliveryRow>(
        "SELECT * FROM deliveries WHERE state = 'leased' AND lease_until <= ? LIMIT 200",
        now,
      )
      .toArray();
    const stale = sql
      .exec<{ id: string; attempt: number }>(
        "SELECT id, attempt FROM deliveries WHERE state = 'pending' AND start_by <= ? LIMIT 200",
        now,
      )
      .toArray();
    let pruned = 0;
    this.#storage.transactionSync(() =>
      this.#write(now, (exec) => {
        for (const row of lost) {
          const sub = this.subscription(row.subscription_id);
          const onLost = sub?.spec.onLost ?? "wait-for-place";
          const maxAttempts = sub?.spec.retry?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
          const outOfAttempts = row.attempt - row.snoozes >= maxAttempts;
          const [state, placeId, error]: [DeliveryState, string | null, string] =
            onLost === "fail" || outOfAttempts
              ? [
                  "failed",
                  row.place_id,
                  `The lease on ${row.place_id} ran out${outOfAttempts ? " on the last attempt" : ""}.`,
                ]
              : onLost === "retry-elsewhere"
                ? ["pending", null, `The lease on ${row.place_id} ran out; another machine may take it.`]
                : [
                    "pending",
                    row.place_id,
                    `The lease on ${row.place_id} ran out; it waits for that machine.`,
                  ];
          exec(
            `UPDATE deliveries SET state = ?, lease_until = NULL, next_at = ?, place_id = ?, error = ?, updated_at = ?
             WHERE id = ? AND state = 'leased' AND attempt = ? AND lease_until <= ?`,
            state,
            state === "pending" ? now : null,
            placeId,
            error,
            now,
            row.id,
            row.attempt,
            now,
          );
        }
        for (const row of stale)
          exec(
            `UPDATE deliveries SET state = 'dropped', next_at = NULL, error = 'No machine took it before startTimeout.',
               updated_at = ?
             WHERE id = ? AND state = 'pending' AND attempt = ?`,
            now,
            row.id,
            row.attempt,
          );
        pruned = exec(
          `DELETE FROM deliveries WHERE id IN (
             SELECT id FROM deliveries WHERE state NOT IN ('pending', 'leased') AND updated_at < ? LIMIT ${PRUNE_BATCH})
           RETURNING id`,
          now - DELIVERIES_KEPT_MS,
        ).rows.length;
      }),
    );
    return { lost: lost.length, dropped: stale.length, pruned };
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
           UNION ALL SELECT min(start_by) FROM deliveries WHERE state = 'pending' AND start_by IS NOT NULL)`,
        now,
      )
      .toArray();
    return row?.at ?? null;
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
    if (subscriptionIds.length === 0) return [];
    const marks = subscriptionIds.map(() => "?").join(", ");
    return this.#sql
      .exec<DeliveryRow>(
        `SELECT * FROM deliveries WHERE subscription_id IN (${marks}) ${filter.state === undefined ? "" : "AND state = ?"}
         ORDER BY created_at DESC, id LIMIT ?`,
        ...subscriptionIds,
        ...(filter.state === undefined ? [] : [filter.state]),
        filter.limit,
      )
      .toArray()
      .map(toView);
  }

  /** Runs a final delivery once more with fresh attempts. The attempt count stays, so an old lease stays fenced. */
  replay(id: string, now: number): boolean {
    const row = this.#row(id);
    if (row === null || row.state === "pending" || row.state === "leased") return false;
    const sub = this.subscription(row.subscription_id);
    let changed = false;
    this.#write(now, (exec) => {
      changed =
        exec(
          `UPDATE deliveries SET state = 'pending', next_at = ?, snoozes = attempt, place_id = NULL, start_by = ?,
             error = NULL, updated_at = ?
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

  /** Cancels an open delivery. A running handler gets `canceled` at its next heartbeat. */
  cancel(id: string, now: number, reason: string): boolean {
    const row = this.#row(id);
    if (row === null || (row.state !== "pending" && row.state !== "leased")) return false;
    let changed = false;
    this.#write(now, (exec) => {
      changed =
        exec(
          `UPDATE deliveries SET state = 'canceled', lease_until = NULL, next_at = NULL, error = ?, updated_at = ?
           WHERE id = ? AND state = ? AND attempt = ? RETURNING id`,
          reason,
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

  /**
   * The event types that the daemon of `placeId` should report: the events that a machine publishes (`place.*`,
   * `service.crashed`) about a card that it runs, which some subscription takes. Any other event costs it no call.
   */
  subscribedEvents(graph: Graph, placeId: CardId): EventType[] {
    const cards = [...graph.cards.values()].filter((card) => machinePlace(card) === placeId);
    const types = new Set<EventType>();
    for (const [type, subs] of this.#subscriptions())
      if (
        BUILT_IN_EVENTS[type].publishedBy === "place" &&
        subs.some((sub) => cards.some((card) => isSubject(graph, sub.spec, card.id)))
      )
        types.add(type);
    return [...types].toSorted();
  }
}
