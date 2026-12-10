// The ops of events, subscriptions and deliveries (docs/v3/architecture.md section 1.6). The Worker decodes every
// input with these schemas; the UI and the CLI import only the types, through `@kitshn/core/client`.
import { Schema } from "effect";
import { EVENT_TYPES, EventEnvelopeSchema } from "./events.ts";
import { CAPABILITY_CONFIG_MAX_CHARS } from "./capability-config.ts";
import { CardIdSchema as CardId, IdSchema as Id, RunOnTargetSchema, TimeSchema as Time } from "./ops.ts";

const RoomId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/));
const EventTypeSchema = Schema.Literals(EVENT_TYPES);
const Field = Schema.String.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const MINUTE = 60_000;
/** A duration in milliseconds, from 1 second to 7 days. */
const Duration = Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 7 * 24 * 60 * MINUTE }));

/** The states of a delivery (`deliveries.state`). `pending` and `leased` are open; the rest are final. */
export const DELIVERY_STATES = [
  "pending",
  "leased",
  "succeeded",
  "failed",
  "dead",
  "canceled",
  "dropped",
] as const;
export type DeliveryState = (typeof DELIVERY_STATES)[number];
export const OPEN_DELIVERY_STATES: readonly DeliveryState[] = ["pending", "leased"];

/** What a lost lease does: wait for the same machine (default), let another candidate claim it, or fail. */
export const ON_LOST = ["wait-for-place", "retry-elsewhere", "fail"] as const;
export const CONCURRENCY_MODES = ["queue", "cancel-previous", "drop"] as const;

/**
 * What runs for a delivery. `command` and `recipe` run on a machine of `runOn` as a Job (PR B adds their runner);
 * `op` is one kitshn op that the kernel runs as the subscriber.
 */
export const HandlerSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("command"),
    run: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  }),
  Schema.Struct({ kind: Schema.Literal("recipe"), repo: CardId, export: Field }),
  Schema.Struct({
    kind: Schema.Literal("op"),
    op: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/)),
    input: Schema.Record(Schema.String, Schema.Json).check(
      Schema.makeFilter((input: object) => JSON.stringify(input).length <= CAPABILITY_CONFIG_MAX_CHARS, {
        expected: `an input of at most ${CAPABILITY_CONFIG_MAX_CHARS} characters of JSON`,
      }),
    ),
  }),
]);
export type Handler = typeof HandlerSchema.Type;

/** A scalar that `where.match` compares one payload field with. */
const MatchValue = Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]);

/** What a subscription reacts to and how its deliveries run. */
export const SubscriptionSpecSchema = Schema.Struct({
  on: EventTypeSchema,
  where: Schema.Struct({
    /** One card, or every card of a Room and its Folders. */
    subject: Schema.Union([CardId, Schema.Struct({ room: RoomId })]),
    /** Each named payload field must equal its value. */
    match: Schema.optionalKey(Schema.Record(Field, MatchValue).check(Schema.isMaxProperties(10))),
  }),
  /** The machines that may run a `command` or `recipe` handler; an `op` handler takes none. */
  runOn: Schema.optionalKey(RunOnTargetSchema),
  handler: HandlerSchema,
  /** At most `limit` (default 1) leased deliveries per `key` value; a new one queues, cancels the old, or is dropped. */
  concurrency: Schema.optionalKey(
    Schema.Struct({
      mode: Schema.Literals(CONCURRENCY_MODES),
      limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))),
      key: Schema.optionalKey(Field),
    }),
  ),
  /** Trailing: a new event replaces a pending one of the same key and waits `period` of quiet. */
  debounce: Schema.optionalKey(Schema.Struct({ key: Schema.optionalKey(Field), period: Duration })),
  /** Leading: at most `limit` deliveries of the same key start per `period`; the rest are dropped. */
  throttle: Schema.optionalKey(
    Schema.Struct({
      key: Schema.optionalKey(Field),
      limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
      period: Duration,
    }),
  ),
  retry: Schema.optionalKey(
    Schema.Struct({
      maxAttempts: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))),
    }),
  ),
  onLost: Schema.optionalKey(Schema.Literals(ON_LOST)),
  /** When every machine of `runOn` is offline: `true` keeps one deduped run for later, else the event is skipped. */
  catchUp: Schema.optionalKey(Schema.Boolean),
  /** A delivery that no machine claimed in this time is dropped. */
  startTimeout: Schema.optionalKey(Duration),
});
export type SubscriptionSpec = typeof SubscriptionSpecSchema.Type;

const SubscriptionView = Schema.Struct({
  id: Id,
  owner: Schema.String,
  spec: SubscriptionSpecSchema,
  createdAt: Time,
  updatedAt: Time,
});

const DeliveryView = Schema.Struct({
  id: Id,
  subscriptionId: Id,
  event: EventEnvelopeSchema,
  state: Schema.Literals(DELIVERY_STATES),
  attempt: Count,
  placeId: Schema.NullOr(CardId),
  nextAt: Schema.NullOr(Time),
  leaseUntil: Schema.NullOr(Time),
  error: Schema.NullOr(Schema.String),
  createdAt: Time,
  updatedAt: Time,
});

/** A snooze waits at least 10 s, and one delivery snoozes at most `MAX_SNOOZES` times, so a handler cannot spin. */
export const MIN_SNOOZE_MS = 10_000;
export const MAX_SNOOZES = 50;
/** The subscriptions that one Member may hold. */
export const MAX_SUBSCRIPTIONS_PER_MEMBER = 100;

/** What a handler reports at its end. `retry` spends an attempt; `snooze` waits without one; `term` dead-letters. */
export const OutcomeSchema = Schema.Union([
  Schema.Struct({ _tag: Schema.Literal("ack") }),
  Schema.Struct({ _tag: Schema.Literal("retry"), delay: Schema.optionalKey(Duration) }),
  Schema.Struct({
    _tag: Schema.Literal("snooze"),
    delay: Schema.Int.check(Schema.isBetween({ minimum: MIN_SNOOZE_MS, maximum: 7 * 24 * 60 * MINUTE })),
  }),
  Schema.Struct({ _tag: Schema.Literal("term"), reason: Schema.String.check(Schema.isMaxLength(1000)) }),
]);
export type Outcome = typeof OutcomeSchema.Type;

/** A checkpoint that a handler keeps across attempts: one small JSON value. */
const Checkpoint = Schema.Json.check(
  Schema.makeFilter((value: unknown) => JSON.stringify(value).length <= 16_384, {
    expected: "a checkpoint of at most 16 KiB of JSON",
  }),
);

/** A lease: the fencing token `attempt` goes with every heartbeat and the end. */
const Lease = Schema.Struct({ deliveryId: Id, attempt: Schema.Int.check(Schema.isGreaterThan(0)) });

interface EventOpDef<I extends Schema.Top, O extends Schema.Top> {
  readonly input: I;
  readonly output: O;
  readonly description: string;
  /** The op writes nothing and returns only what the caller reaches. */
  readonly read?: true;
  /** The op only takes work away, so it runs during a Pause (K-1504). */
  readonly lowersAccess?: true;
  /** Only a machine calls it, with its own service token: no agent tool offers it. */
  readonly machineOnly?: true;
}
const defineEventOp = <I extends Schema.Top, O extends Schema.Top>(def: EventOpDef<I, O>) => def;

export const eventOps = {
  "events.publish": defineEventOp({
    input: Schema.Struct({
      type: EventTypeSchema,
      subject: CardId,
      /** The id of the event at its source; a second publish of the same id reaches no subscriber twice. */
      id: Id,
      seq: Schema.optionalKey(Count),
      data: Schema.Json,
      /** The delivery whose handler publishes this event, for the loop guard. */
      causationId: Schema.optionalKey(Id),
    }),
    output: Schema.Struct({ id: Id, deliveries: Count, skipped: Count }),
    machineOnly: true,
    description:
      "Publish an event about a card. Only the machine that runs the card publishes a machine event; kitshn publishes the rest itself.",
  }),
  "subscriptions.create": defineEventOp({
    input: SubscriptionSpecSchema,
    output: Schema.Struct({ subscriptionId: Id }),
    description:
      "Subscribe to an event of a card or of every card of a Room. Needs event:<type> at the level of the event on the subject, and exec.run on at least one machine of runOn. Edge op handlers are not yet supported.",
  }),
  "subscriptions.update": defineEventOp({
    input: Schema.Struct({ subscriptionId: Id, spec: SubscriptionSpecSchema }),
    output: Schema.Struct({}),
    description: "Replace the spec of your own subscription, under the same checks as subscriptions.create.",
  }),
  "subscriptions.delete": defineEventOp({
    input: Schema.Struct({ subscriptionId: Id }),
    output: Schema.Struct({}),
    description:
      "Delete a subscription and its open deliveries: your own, or one about a card or Room that you control.",
    lowersAccess: true,
  }),
  "subscriptions.list": defineEventOp({
    input: Schema.Struct({}),
    output: Schema.Struct({ subscriptions: Schema.Array(SubscriptionView) }),
    description: "List your subscriptions and those about the cards and Rooms that you control.",
    read: true,
  }),
  "deliveries.list": defineEventOp({
    input: Schema.Struct({
      subscriptionId: Schema.optionalKey(Id),
      state: Schema.optionalKey(Schema.Literals(DELIVERY_STATES)),
      limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
    }),
    output: Schema.Struct({ deliveries: Schema.Array(DeliveryView) }),
    description: "List the deliveries of the subscriptions that subscriptions.list shows, newest first.",
    read: true,
  }),
  "deliveries.replay": defineEventOp({
    input: Schema.Struct({ deliveryId: Id }),
    output: Schema.Struct({}),
    description:
      "Run a delivery that ended (failed, dead, canceled or dropped) once more, with fresh attempts.",
  }),
  "deliveries.cancel": defineEventOp({
    input: Schema.Struct({ deliveryId: Id }),
    output: Schema.Struct({}),
    description: "Cancel an open delivery. A running handler learns it at its next heartbeat.",
    lowersAccess: true,
  }),
  "deliveries.claim": defineEventOp({
    input: Schema.Struct({}),
    output: Schema.Struct({
      delivery: Schema.NullOr(
        Schema.Struct({
          deliveryId: Id,
          attempt: Schema.Int.check(Schema.isGreaterThan(0)),
          leaseUntil: Time,
          event: EventEnvelopeSchema,
          handler: HandlerSchema,
          checkpoint: Schema.NullOr(Schema.Json),
        }),
      ),
    }),
    machineOnly: true,
    description:
      "For a machine: lease the next delivery that it should run, for 2 minutes. Each lease counts a new attempt.",
  }),
  "deliveries.heartbeat": defineEventOp({
    input: Schema.Struct({ ...Lease.fields, checkpoint: Schema.optionalKey(Checkpoint) }),
    output: Schema.Struct({ status: Schema.Literals(["ok", "fenced", "canceled"]) }),
    machineOnly: true,
    description:
      "For a machine: extend the lease of a running delivery and keep a checkpoint. fenced or canceled: stop the handler.",
  }),
  "deliveries.complete": defineEventOp({
    input: Schema.Struct({
      ...Lease.fields,
      outcome: OutcomeSchema,
      checkpoint: Schema.optionalKey(Checkpoint),
    }),
    output: Schema.Struct({ status: Schema.Literals(["ok", "fenced"]) }),
    machineOnly: true,
    description: "For a machine: end the lease of a delivery with ack, retry, snooze or term.",
  }),
};

type EventOps = typeof eventOps;
export type EventOpName = keyof EventOps;
export type EventOpInput<K extends EventOpName> = EventOps[K]["input"]["Type"];
export type EventOpOutput<K extends EventOpName> = EventOps[K]["output"]["Type"];
export type SubscriptionView = typeof SubscriptionView.Type;
export type DeliveryView = typeof DeliveryView.Type;

export const eventOpNames = Object.keys(eventOps) as EventOpName[];
export const isEventOpName = (name: string): name is EventOpName => Object.hasOwn(eventOps, name);
/** The namespaces of these ops, which no plugin takes as its name. */
export const EVENT_OP_NAMESPACES: ReadonlySet<string> = new Set(
  eventOpNames.map((name) => name.split(".")[0]!),
);

/** Decodes the input of an event op. Throws a `SchemaError` on input that does not match. */
export function decodeEventOpInput<K extends EventOpName>(name: K, input: unknown): EventOpInput<K> {
  const schema: Schema.Decoder<EventOpInput<K>> = eventOps[name].input;
  return Schema.decodeUnknownSync(schema)(input);
}
