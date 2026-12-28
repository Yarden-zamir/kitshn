// The ops of events, subscriptions and deliveries (docs/v3/architecture.md section 1.6). The Worker decodes every
// input with these schemas; the UI and the CLI import only the types, through `@kitshn/core/client`.
import { EXECUTION_STATES, EXECUTION_TARGETS, EXECUTION_ORIGINS } from "./jobs.ts";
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
/** How long one run of a machine handler may take before its machine kills it: by default 15 minutes, at most 6 hours, as GitHub gives a job. */
export const DEFAULT_HANDLER_TIMEOUT_MS = 15 * MINUTE;
export const MAX_HANDLER_TIMEOUT_MS = 6 * 60 * MINUTE;
const HandlerTimeout = Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: MAX_HANDLER_TIMEOUT_MS }));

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
/** The shell command line of a `command` handler. */
const CommandRun = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
export const CONCURRENCY_MODES = ["queue", "cancel-previous", "drop"] as const;

/**
 * What runs for a delivery. `command` (a shell command line) and `recipe` (the `async run(event, ctx)` of a
 * `subscribe(...)` in the `kitshn.recipe.ts` of a repo card, by its name) run on a machine of `runOn`; `op` is one
 * kitshn op that the kernel runs as the subscriber, with no machine.
 */
const OpName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]*$/));
const OpInput = Schema.Record(Schema.String, Schema.Json).check(
  Schema.makeFilter((input: object) => JSON.stringify(input).length <= CAPABILITY_CONFIG_MAX_CHARS, {
    expected: `an input of at most ${CAPABILITY_CONFIG_MAX_CHARS} characters of JSON`,
  }),
);

// The CLI fills the revision after it compiles the recipe. Only a bound callback can reach a machine.
export const CALLBACK_REVISION = /^[0-9a-f]{40}$/;
/** The reason a recipe-function delivery stops when no machine in `runOn` has Bun or Node 24+. */
export const NO_RECIPE_RUNTIME =
  "Recipe functions need Bun or Node 24 or later. Install one on this machine and run the delivery again.";
const Revision = Schema.String.check(Schema.isPattern(CALLBACK_REVISION));
const CommandHandler = Schema.Struct({ kind: Schema.Literal("command"), run: CommandRun });
const RecipeHandler = Schema.Struct({
  kind: Schema.Literal("recipe"),
  repo: CardId,
  export: Field,
  revision: Schema.optionalKey(Revision),
});
export const MachineHandlerSchema = Schema.Union([
  CommandHandler,
  Schema.Struct({ ...RecipeHandler.fields, revision: Revision }),
]);
export type MachineHandler = typeof MachineHandlerSchema.Type;
export const HandlerSchema = Schema.Union([
  CommandHandler,
  RecipeHandler,
  Schema.Struct({ kind: Schema.Literal("op"), op: OpName, input: OpInput }),
]);
export type Handler = typeof HandlerSchema.Type;

/** The file of a workflow in `.github/workflows` of the repo of the event, with a `workflow_dispatch` trigger. */
const FallbackWorkflow = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}\.ya?ml$/));

/** A scalar that `where.match` compares one payload field with. */
const MatchValue = Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]);
const Match = Schema.Record(Field, MatchValue).check(Schema.isMaxProperties(10));

/** Who hears of a delivery that ends: `on-fail` (default) pushes the subscriber when it fails or dies. */
export const SUBSCRIPTION_NOTIFY = ["on-fail", "always", "never"] as const;
export type SubscriptionNotify = (typeof SUBSCRIPTION_NOTIFY)[number];
/** The vault cards whose keys a machine handler gets as variables. */
export const MAX_SUBSCRIPTION_SECRETS = 10;

/** What a subscription is about: one card, or every card of a Room and its Folders. */
const SubjectSchema = Schema.Union([CardId, Schema.Struct({ room: RoomId })]);

const RecipeSource = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));
/** What a subscription reacts to and how its deliveries run. */
export const SubscriptionSpecSchema = Schema.Struct({
  on: EventTypeSchema,
  where: Schema.Struct({
    subject: SubjectSchema,
    /** Each named payload field must equal its value. In the name of a branch or a tag, `*` stands for any text. */
    match: Schema.optionalKey(Match),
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
      /** At most this many go on at once on one machine, whatever the key. The others wait, or go to another machine. */
      perMachine: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))),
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
  /**
   * When every machine of `runOn` is offline: `true` keeps one deduped run for later, else the event is skipped. An
   * event about one item (`namesItem`) always waits, unless this is `false`.
   */
  catchUp: Schema.optionalKey(Schema.Boolean),
  /** A delivery that no machine claimed in this time is dropped. */
  startTimeout: Schema.optionalKey(Duration),
  /** A run of a `command` or `recipe` handler that takes longer is killed and retried (`DEFAULT_HANDLER_TIMEOUT_MS`). */
  timeout: Schema.optionalKey(HandlerTimeout),
  /**
   * A `command` handler of a `local` event (`place.*`) also runs on its machine while that machine is offline: the
   * daemon keeps it in its synced triggers and reports the run when it connects again.
   */
  offline: Schema.optionalKey(Schema.Boolean),
  /**
   * Vault cards whose keys a machine handler gets as variables, read under the subscriber's Wires at each lease
   * (`deliveries.credentials`). Never written to disk.
   */
  secrets: Schema.optionalKey(
    Schema.Array(CardId).check(Schema.isUnique(), Schema.isMaxLength(MAX_SUBSCRIPTION_SECRETS)),
  ),
  /**
   * For a command of `github.tagged`: the files that go into the GitHub release of the tag after exit 0, in this order.
   * Each is a pattern relative to the checkout.
   */
  files: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))).check(
      Schema.isUnique(),
      Schema.isMinLength(1),
      Schema.isMaxLength(20),
    ),
  ),
  /**
   * With `files`: `true` makes a missing release of the tag a pre-release. `false` makes it a normal one, but only once
   * all files are there. Without it, a tag with a `-` gets a pre-release. A release that somebody else made stays as it is.
   */
  prerelease: Schema.optionalKey(Schema.Boolean),
  /**
   * When a push says how a run ended: to the subscriber, or for a repository to the people who control the card. Without
   * it, `on-fail` for a person and `never` for a repository.
   */
  notify: Schema.optionalKey(Schema.Literals(SUBSCRIPTION_NOTIFY)),
  /** GitHub Actions runs this workflow instead when no machine of `runOn` can: for a run that builds a commit. */
  fallback: Schema.optionalKey(FallbackWorkflow),
  /**
   * The recipe that declared it: `kitshn deploy` keeps the subscription `name` in step, and so does `kitshn apply` on
   * the machine `repo`.
   */
  recipe: Schema.optionalKey(
    Schema.Struct({
      repo: Schema.optionalKey(CardId),
      /**
       * Which recipe: `owner/name` of a GitHub repo, or the folder of a local `kitshn apply`. Two recipes
       * applied on one machine keep each other's subscriptions.
       */
      source: RecipeSource,
      name: Field,
    }),
  ),
});
export type SubscriptionSpec = typeof SubscriptionSpecSchema.Type;
/** The subscriptions of one app of a recipe, which its deploy brings along. */
export const RecipeEventsSchema = Schema.Struct({
  source: RecipeSource,
  specs: Schema.Array(SubscriptionSpecSchema).check(Schema.isMaxLength(100)),
});
export type RecipeEvents = typeof RecipeEventsSchema.Type;

/** What a person still has to do on GitHub for the caller's own subscriptions, as whole sentences. Absent: nothing. */
const GitHubGaps = { github: Schema.optionalKey(Schema.Array(Schema.String)) };
/** What works only in part, and what to do. */
export const Warned = { warning: Schema.optionalKey(Schema.String) };
const Version = Schema.Int.check(Schema.isGreaterThan(0));
const SubscriptionView = Schema.Struct({
  version: Version,
  id: Id,
  owner: Schema.String,
  spec: SubscriptionSpecSchema,
  createdAt: Time,
  updatedAt: Time,
  /** Who approved that it runs by itself, as `actions.schedules` says it. None: it needs no approval. */
  approval: Schema.optionalKey(
    Schema.Struct({
      request: Id,
      at: Time,
      by: Schema.Array(Schema.String),
      people: Count,
      ended: Schema.NullOr(
        Schema.Struct({
          at: Time,
          why: Schema.Literals(["pause", "off", "share", "end", "copy"]),
          by: Schema.optionalKey(Schema.String),
        }),
      ),
      /** The events that waited when it ended. They never run. */
      dropped: Schema.optionalKey(Count),
    }),
  ),
});

/** The same observation for a Job or one lease. No command, environment or process output. */
export const ExecutionSchema = Schema.Struct({
  id: Schema.String,
  attempt: Version,
  owner: Schema.NullOr(CardId),
  authority: Schema.String,
  revision: Schema.NullOr(Revision),
  target: Schema.Literals(EXECUTION_TARGETS),
  commandId: Schema.NullOr(Schema.String),
  parentExecutionId: Schema.NullOr(Schema.String),
  origin: Schema.Literals(EXECUTION_ORIGINS),
  state: Schema.Literals(EXECUTION_STATES),
  log: Schema.Literals(["jobs.output", "summary", "delivery"]),
  startedAt: Time,
  endedAt: Schema.NullOr(Time),
});
export type Execution = typeof ExecutionSchema.Type;

/** The most files that one run puts into a release. */
export const MAX_RELEASE_FILES = 100;
/** The GitHub release that got the `files` of a run, and what it got. */
export const ReleaseSchema = Schema.Struct({
  // The map links it, and a machine reports it.
  url: Schema.String.check(Schema.isPattern(/^https:\/\/github\.com\/[^\s]{1,900}$/)),
  files: Schema.Array(
    Schema.Struct({ name: Schema.String.check(Schema.isMaxLength(255)), size: Count }),
  ).check(Schema.isMaxLength(MAX_RELEASE_FILES)),
});
export type Release = typeof ReleaseSchema.Type;

const DeliveryView = Schema.Struct({
  subscriptionVersion: Version,
  target: Schema.Literals(EXECUTION_TARGETS),
  executions: Schema.Array(ExecutionSchema),
  id: Id,
  subscriptionId: Id,
  event: EventEnvelopeSchema,
  state: Schema.Literals(DELIVERY_STATES),
  /** The leases so far: the fencing token. A snooze gives its lease back, so `snoozes` of them spent no attempt. */
  attempt: Count,
  snoozes: Count,
  placeId: Schema.NullOr(CardId),
  nextAt: Schema.NullOr(Time),
  leaseUntil: Schema.NullOr(Time),
  error: Schema.NullOr(Schema.String),
  /** The release that has the files of this run. */
  release: Schema.optionalKey(ReleaseSchema),
  /** GitHub Actions has it, because no machine could run it. */
  fallback: Schema.Boolean,
  /** What the commit shows on GitHub, in the same words, for a run that builds one. `url`: the run on GitHub Actions. */
  check: Schema.optionalKey(Schema.Struct({ title: Schema.String, url: Schema.optionalKey(Schema.String) })),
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

/** The exit code with which a command says "not on this machine", for example on battery (EX_TEMPFAIL of sysexits.h). */
export const NOT_HERE_EXIT = 75;
/** How the command of a run ended. kitshn decides what follows from it. A signal has no code. */
const Exited = Schema.Struct({
  _tag: Schema.Literal("exited"),
  code: Schema.NullOr(Schema.Int),
  signal: Schema.NullOr(Schema.String.check(Schema.isMaxLength(20))),
  timedOut: Schema.optionalKey(Schema.Literal(true)),
  /** Why a build is not for this machine (`NOT_HERE_EXIT`) or failed, in its own words. */
  why: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300))),
  /** What became of the `files` of the subscription after exit 0. A `problem` is a whole sentence. */
  release: Schema.optionalKey(
    Schema.Union([ReleaseSchema, Schema.Struct({ problem: Schema.String.check(Schema.isMaxLength(1000)) })]),
  ),
});
/** The machine could not start the command: no checkout, no keys, no process. */
const NotStarted = Schema.Struct({
  _tag: Schema.Literal("not-started"),
  reason: Schema.String.check(Schema.isMaxLength(1000)),
  /** The part of the reason that names nothing, for whoever sees the commit or the Jobs of the app. */
  shown: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
});
/** What a machine reports at the end of a run: the outcome of a function, or how a command ended. */
export const RunEndSchema = Schema.Union([...OutcomeSchema.members, Exited, NotStarted]);
export type RunEnd = typeof RunEndSchema.Type;

/** Where the machine that holds an attempt downloads the file of its event, with its own service token. */
export const DELIVERY_FILES_PATH = "/connect/deliveries";
export const deliveryFilePath = (lease: { readonly deliveryId: string; readonly attempt: number }) =>
  `${DELIVERY_FILES_PATH}/${lease.deliveryId}/${lease.attempt}/file`;

/** The most of a log and the most notes that a machine sends at the end of a run, for the check on the commit. */
export const MAX_LOG_TAIL_BYTES = 60_000;
export const MAX_NOTES = 50;
/** One line of `::error file=…,line=…::…` that a command printed, as GitHub shows it on the diff. */
const Note = Schema.Struct({
  level: Schema.Literals(["notice", "warning", "failure"]),
  path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  startLine: Schema.Int.check(Schema.isGreaterThan(0)),
  endLine: Schema.Int.check(Schema.isGreaterThan(0)),
  message: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
  title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(255))),
});
/** What a run printed, masked. GitHub can show it to everybody, and kitshn keeps it only in memory until GitHub has it. */
const Printed = Schema.Struct({
  log: Schema.String.check(Schema.isMaxLength(MAX_LOG_TAIL_BYTES)),
  notes: Schema.Array(Note).check(Schema.isMaxLength(MAX_NOTES)),
});
export type Printed = typeof Printed.Type;

/** A checkpoint that a handler keeps across attempts: one small JSON value. */
const Checkpoint = Schema.Json.check(
  Schema.makeFilter((value: unknown) => JSON.stringify(value).length <= 16_384, {
    expected: "a checkpoint of at most 16 KiB of JSON",
  }),
);

/** A lease: the fencing token `attempt` goes with every heartbeat and the end. */
const Lease = Schema.Struct({ deliveryId: Id, attempt: Schema.Int.check(Schema.isGreaterThan(0)) });

/**
 * One offline trigger of a machine, in the `events` message of `/connect`: a subscription with `offline: true` and a
 * `command` handler, whose `local` event this machine publishes about `subjects`, which runs on this machine, and
 * whose subscriber holds it now with no passkey and no Ask. The daemon keeps the list in `triggers.json`.
 */
export const OfflineTriggerSchema = Schema.Struct({
  subscriptionId: Id,
  /** Text, because another version of kitshn can name a type that this machine does not know. Nothing fires it here. */
  on: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  /** The cards of this machine that the subscription's subject covers. */
  subjects: Schema.Array(CardId),
  match: Schema.optionalKey(Match),
  run: CommandRun,
  maxAttempts: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })),
  /** How long one run may take (the subscription's `timeout`, else `DEFAULT_HANDLER_TIMEOUT_MS`). */
  timeoutMs: HandlerTimeout,
  /**
   * When the subscriber's covering Wire ends (the earliest end among the Wires that give it the event and `events.run`),
   * or null for none: from then on the daemon runs the trigger no more, even offline.
   */
  until: Schema.NullOr(Time),
});
export type OfflineTrigger = typeof OfflineTriggerSchema.Type;

/** One run of an offline trigger, which the daemon reports when it connects again (`deliveries.report`). */
const OfflineRun = Schema.Struct({
  subscriptionId: Id,
  /** The event as the machine saw it; its source is `place:<placeId>` of the caller. */
  event: Schema.Struct({
    id: Id,
    type: EventTypeSchema,
    subject: CardId,
    seq: Count,
    time: Time,
    data: Schema.Json,
  }),
  ok: Schema.Boolean,
  error: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1000))),
  attempts: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })),
  ranAt: Time,
});
/** The runs that one `deliveries.report` takes. */
export const MAX_REPORTED_RUNS = 50;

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

const RepoAccess = Schema.Struct({
  fullName: Schema.String,
  token: Schema.String,
  expiresAt: Schema.String,
  /** The branch of now, not of the time of the event: only its commits get keys. */
  defaultBranch: Schema.String,
});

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
    output: Schema.Struct({ subscriptionId: Id, ...GitHubGaps, ...Warned }),
    description:
      "Subscribe to an event of a card or of every card of a Room. Needs event:<type> at the level of the event on the subject; a command or recipe handler needs events.run on at least one machine of runOn, and an op handler runs in kitshn as you.",
  }),
  "subscriptions.replace": defineEventOp({
    input: Schema.Struct({
      /** The machine of a local `kitshn apply`. A deploy names none, and never touches those of an apply. */
      repo: Schema.optionalKey(CardId),
      source: RecipeSource,
      expected: Schema.Array(Schema.Struct({ id: Id, version: Version })).check(
        Schema.isMaxLength(MAX_SUBSCRIPTIONS_PER_MEMBER),
      ),
      keep: Schema.Array(Id).check(Schema.isUnique(), Schema.isMaxLength(MAX_SUBSCRIPTIONS_PER_MEMBER)),
      specs: Schema.Array(SubscriptionSpecSchema).check(Schema.isMaxLength(MAX_SUBSCRIPTIONS_PER_MEMBER)),
    }),
    output: Schema.Struct({
      changed: Count,
      /** The names of those that do not run, because their approvals ended. A deploy never starts one again. */
      stopped: Schema.optionalKey(Schema.Array(Schema.String)),
      /** The change is live, and this request asks for one more machine of `runOn`. */
      askId: Schema.optionalKey(Id),
      ...GitHubGaps,
      ...Warned,
    }),
    description:
      "Replace your recipe subscriptions together. Supply the ids and versions from subscriptions.list and keep the ids of skipped apps.",
  }),
  "subscriptions.update": defineEventOp({
    input: Schema.Struct({ subscriptionId: Id, spec: SubscriptionSpecSchema }),
    output: Schema.Struct({ ...GitHubGaps, ...Warned }),
    description: "Replace the spec of your own subscription, under the same checks as subscriptions.create.",
  }),
  "subscriptions.delete": defineEventOp({
    input: Schema.Struct({ subscriptionId: Id }),
    output: Schema.Struct({}),
    description:
      "Retire a subscription and fence its open deliveries: your own, or one about a card or Room that you control.",
    lowersAccess: true,
  }),
  "subscriptions.end": defineEventOp({
    input: Schema.Struct({ subscriptionId: Id }),
    output: Schema.Struct({}),
    description:
      "End that a subscription runs by itself on the approvals of several people. It stays, and subscriptions.update with the same spec asks again. Its subscriber may do it, whoever approved it, and whoever controls its card or Room.",
    lowersAccess: true,
  }),
  "subscriptions.list": defineEventOp({
    input: Schema.Struct({ cardId: Schema.optionalKey(CardId) }),
    output: Schema.Struct({
      subscriptions: Schema.Array(SubscriptionView),
      /** What the subscriptions are about that only a passkey shows, each subject once. Absent when there are none. */
      locked: Schema.optionalKey(Schema.Array(SubjectSchema)),
      /**
       * For a workflow run of a repository: its own builds that lack the keys, or the share of a machine that `runOn`
       * names now. `subscriptions.replace` asks for it. Absent: nothing.
       */
      lacks: Schema.optionalKey(Schema.Array(Id)),
      ...GitHubGaps,
    }),
    description:
      "List your subscriptions, those about the cards and Rooms that you control, and those that you approved. cardId: also those about this card, if several people have to approve that. It asks them once, for an hour.",
    read: true,
  }),
  "deliveries.list": defineEventOp({
    input: Schema.Struct({
      cardId: Schema.optionalKey(CardId),
      subscriptionId: Schema.optionalKey(Id),
      state: Schema.optionalKey(Schema.Literals(DELIVERY_STATES)),
      limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
    }),
    output: Schema.Struct({ deliveries: Schema.Array(DeliveryView) }),
    description:
      "List the deliveries of the subscriptions that subscriptions.list shows, newest first. cardId: as there.",
    read: true,
  }),
  "deliveries.replay": defineEventOp({
    input: Schema.Struct({ deliveryId: Id }),
    /** The new run of a commit. */
    output: Schema.Struct({ deliveryId: Schema.optionalKey(Id) }),
    description:
      "Run a delivery that ended (failed, dead, canceled or dropped) once more, with fresh attempts. Whoever controls the card builds a commit again, also after it passed, and that is a new run (deliveryId).",
  }),
  "deliveries.cancel": defineEventOp({
    input: Schema.Struct({ deliveryId: Id }),
    output: Schema.Struct({}),
    description: "Cancel an open delivery. A running handler learns it at its next heartbeat.",
    lowersAccess: true,
  }),
  "deliveries.claim": defineEventOp({
    input: Schema.Struct({ pinnedRecipes: Schema.optionalKey(Schema.Boolean) }),
    output: Schema.Struct({
      delivery: Schema.NullOr(
        Schema.Struct({
          deliveryId: Id,
          attempt: Schema.Int.check(Schema.isGreaterThan(0)),
          leaseUntil: Time,
          /** Its type is text, so that an older machine can read a newer one, give the run back and go on. */
          event: Schema.Struct({ ...EventEnvelopeSchema.fields, type: Schema.String }),
          handler: MachineHandlerSchema,
          execution: ExecutionSchema,
          checkpoint: Schema.NullOr(Schema.Json),
          /** The run needs `deliveries.credentials`: its subscription names `secrets`, or it needs code of a repo. */
          credentials: Schema.Boolean,
          /** How long the run may take before the machine kills it (the subscription's `timeout`, else 15 minutes). */
          timeoutMs: HandlerTimeout,
          files: SubscriptionSpecSchema.fields.files,
          prerelease: SubscriptionSpecSchema.fields.prerelease,
        }),
      ),
    }),
    machineOnly: true,
    description:
      "For a machine: lease the next delivery that it should run, for 2 minutes. Each lease counts a new attempt.",
  }),
  "deliveries.heartbeat": defineEventOp({
    input: Schema.Struct({
      ...Lease.fields,
      checkpoint: Schema.optionalKey(Checkpoint),
      /** Whether the machine still gets the code of the commit. It says so only when that takes long. */
      gettingCode: Schema.optionalKey(Schema.Boolean),
    }),
    output: Schema.Struct({
      status: Schema.Literals(["ok", "fenced", "canceled"]),
      /** Milliseconds remaining on the server lease when `status` is `ok`, so the daemon matches kitshn's deadline even when a write is skipped. */
      remainingMs: Schema.optionalKey(Count),
    }),
    machineOnly: true,
    description:
      "For a machine: extend the lease of a running delivery and keep a checkpoint. fenced or canceled: stop the handler.",
  }),
  "deliveries.credentials": defineEventOp({
    /**
     * `release`: the command passed, and the machine asks for a token that puts the `files` of the subscription into the
     * release. That answer has no secrets.
     */
    input: Schema.Struct({ ...Lease.fields, release: Schema.optionalKey(Schema.Literal(true)) }),
    output: Schema.Struct({
      /** The keys of the subscription's `secrets` cards, a later card winning a key that two give. */
      secrets: Schema.Record(Schema.String, Schema.String),
      /** The keys of `secrets` that are secrets (encrypted rows), whose values a handler masks (K-1834). */
      secretKeys: Schema.Array(Schema.String),
      /**
       * The repo and a short-lived read token of it: of the commit for a build, else of the code of a function, else null.
       * With `release`, the token may write the contents.
       */
      repo: Schema.NullOr(RepoAccess),
      /** For a function that builds a commit of another card: the repo of its own code. */
      code: Schema.optionalKey(RepoAccess),
    }),
    machineOnly: true,
    description:
      "For a machine: the secrets and the repo token of a delivery that it holds the lease of, read under the subscriber's Wires. Never store them.",
  }),
  "deliveries.report": defineEventOp({
    input: Schema.Struct({
      runs: Schema.Array(OfflineRun).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_REPORTED_RUNS)),
    }),
    output: Schema.Struct({
      results: Schema.Array(Schema.Literals(["recorded", "duplicate", "refused"])),
    }),
    machineOnly: true,
    description:
      "For a machine: record the runs of its offline triggers as deliveries, once per subscription and event. refused: the subscription is gone or is no offline trigger of this machine.",
  }),
  "deliveries.stopped": defineEventOp({
    input: Lease,
    output: Schema.Struct({ status: Schema.Literals(["ok", "fenced"]) }),
    machineOnly: true,
    lowersAccess: true,
    description: "For a machine: confirm that the canceled attempt stopped.",
  }),
  "deliveries.complete": defineEventOp({
    input: Schema.Struct({
      ...Lease.fields,
      outcome: RunEndSchema,
      printed: Schema.optionalKey(Printed),
      checkpoint: Schema.optionalKey(Checkpoint),
    }),
    output: Schema.Struct({ status: Schema.Literals(["ok", "fenced"]) }),
    machineOnly: true,
    description:
      "For a machine: end the lease of a delivery with the outcome of its function, or with how its command ended.",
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
