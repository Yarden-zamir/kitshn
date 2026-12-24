// The typed events of kitshn (docs/v3/architecture.md section 1.6): past-tense facts that a plugin publishes about a
// card and that subscriptions react to. The registry is closed: a subscription names an exact type of it. The UI
// imports only the types, through `@kitshn/core/client`.
import { Schema } from "effect";
import { EVENT_PREFIX, type Level } from "./model.ts";
import { CardIdSchema as CardId, IdSchema as Id, TimeSchema as Time } from "./ops.ts";

/**
 * One event type. `payload` holds thin ids and metadata, never a secret. `level` is what a subscriber needs on the
 * subject card (`event:<type>` in a Wire `ops` list, or the full level), checked when it subscribes and again at
 * every delivery.
 */
export interface EventDef<P extends Schema.Top> {
  readonly payload: P;
  readonly level: Level;
  /** Additive changes keep the version; a breaking shape takes the next one. */
  readonly version: number;
  /** What the event means, for agents, the CLI and the map. */
  readonly description: string;
  /** The daemon may fire it on its own while offline (`place.login`, `place.wake`), from its synced triggers. */
  readonly local?: true;
  /**
   * Who may publish it: `kernel` (the Worker itself, such as a GitHub webhook or the end of a Job) or `place` (the
   * machine that runs the subject card, through `events.publish`). Nobody else publishes it.
   */
  readonly publishedBy: "kernel" | "place";
  /**
   * Its payload `key` names a key of the subject card. A key name is as private as the key list (pillar 3), so a
   * subscriber gets the event only while it may run `secrets.list` on the card or read that key.
   */
  readonly namesKey?: true;
  /**
   * It is about one item, a file or a row, and nothing else tells the subscriber about that item. A run for it waits
   * while every machine is offline, unless the subscription says `catchUp: false`.
   */
  readonly namesItem?: true;
  /**
   * It names an upload of the subject card. The file and its name are as private as the uploads, so a subscriber gets
   * the event only while it may read them. A handler on a machine also gets a copy of the file.
   */
  readonly namesUpload?: true;
}

export const defineEvent = <P extends Schema.Top>(def: EventDef<P>): EventDef<P> => def;

const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256));
const Sha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{7,64}$/));
const Repo = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
/** The most JSON characters of the `data` of an `app.event`. */
export const APP_EVENT_DATA_MAX_CHARS = 4096;
/** The name of an `app.event`, such as `inbox.ready`. */
export const APP_EVENT_NAME_PATTERN = /^[a-z0-9._-]{1,64}$/;
/** The numeric id of a GitHub repo: kitshn matches a repo card by it, never by a name that a rename moves (K-819). */
const RepoId = Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,19}$/));

/** The built-in events. A plugin event merges in as `<plugin>.<name>`. */
export const BUILT_IN_EVENTS = {
  "place.login": defineEvent({
    payload: Schema.Struct({ placeId: CardId, bootId: Text }),
    level: "control",
    version: 1,
    description: "A person logged in to the desktop of a machine (once per boot).",
    local: true,
    publishedBy: "place",
  }),
  "place.wake": defineEvent({
    payload: Schema.Struct({ placeId: CardId, sleptMs: Count }),
    level: "control",
    version: 1,
    description: "A machine woke from sleep.",
    local: true,
    publishedBy: "place",
  }),
  "place.boot": defineEvent({
    payload: Schema.Struct({ placeId: CardId, bootId: Text }),
    level: "control",
    version: 1,
    description: "A machine started its daemon after a boot.",
    local: true,
    publishedBy: "place",
  }),
  "job.ended": defineEvent({
    payload: Schema.Struct({
      jobId: Id,
      kind: Text,
      state: Text,
      exitCode: Schema.NullOr(Schema.Int),
      placeId: Schema.NullOr(CardId),
      /** Only for the build of a commit: the name of its subscription, and the commit with what named it. */
      name: Schema.optionalKey(Text),
      sha: Schema.optionalKey(Text),
      tag: Schema.optionalKey(Text),
      branch: Schema.optionalKey(Text),
      pr: Schema.optionalKey(Schema.Int),
    }),
    level: "view",
    version: 1,
    description: "A Job of the card ended: succeeded, failed, canceled or lost.",
    publishedBy: "kernel",
  }),
  "service.crashed": defineEvent({
    payload: Schema.Struct({ exitCode: Schema.NullOr(Schema.Int), restarts: Count }),
    level: "view",
    version: 1,
    description: "The process of a service card ended on its own.",
    publishedBy: "place",
  }),
  "github.pushed": defineEvent({
    payload: Schema.Struct({
      repo: Repo,
      repoId: RepoId,
      ref: Text,
      branch: Text,
      sha: Sha,
      before: Schema.NullOr(Sha),
      pusher: Text,
    }),
    level: "view",
    version: 1,
    description: "Commits were pushed to a branch of the repo card (from the GitHub App webhook).",
    publishedBy: "kernel",
  }),
  "github.pr_synced": defineEvent({
    payload: Schema.Struct({
      repo: Repo,
      repoId: RepoId,
      pr: Schema.Int.check(Schema.isGreaterThan(0)),
      action: Text,
      baseRef: Text,
      headRef: Text,
      headSha: Sha,
      /** The head branch lives in another repo. */
      fork: Schema.Boolean,
      author: Text,
      /**
       * The author passes the trust rules of the repo card (`previewTrust`, `trustedActors`, `blockedActors`): a pull
       * request of a fork from an author whom they do not trust is `false`, and it starts nothing.
       */
      trusted: Schema.Boolean,
    }),
    level: "view",
    version: 1,
    description:
      "A pull request of the repo card was opened, updated or reopened (from the GitHub App webhook).",
    publishedBy: "kernel",
  }),
  "github.tagged": defineEvent({
    payload: Schema.Struct({ repo: Repo, repoId: RepoId, tag: Text, sha: Sha }),
    level: "view",
    version: 1,
    description: "A tag was pushed to the repo card (from the GitHub App webhook).",
    publishedBy: "kernel",
  }),
  "site.submitted": defineEvent({
    payload: Schema.Struct({ collection: Text, rowId: Text }),
    level: "use",
    version: 1,
    description: "A visitor added a row to a collection of the Active Site card.",
    publishedBy: "kernel",
    namesItem: true,
  }),
  "site.uploaded": defineEvent({
    payload: Schema.Struct({ uploadId: Text, filename: Text, contentType: Text, sizeBytes: Count }),
    level: "use",
    version: 1,
    description:
      "An upload to the Active Site card finished. A handler on a machine gets a copy of the file: a command in $KITSHN_FILE, a recipe function in ctx.file.path.",
    publishedBy: "kernel",
    namesItem: true,
    namesUpload: true,
  }),
  "app.event": defineEvent({
    payload: Schema.Struct({
      /** The card whose app sent it: the daemon stamps it from the card's own mesh socket, never from the app. */
      cardId: CardId,
      name: Schema.String.check(Schema.isPattern(APP_EVENT_NAME_PATTERN)),
      data: Schema.optionalKey(
        Schema.JsonObject.check(
          Schema.makeFilter((data: object) => JSON.stringify(data).length <= APP_EVENT_DATA_MAX_CHARS, {
            expected: `an object of at most ${APP_EVENT_DATA_MAX_CHARS} characters of JSON`,
          }),
        ),
      ),
    }),
    level: "view",
    version: 1,
    description:
      "The app of the card sent a named signal on its own mesh socket ($KITSHN_MESH_SOCKET, POST /_kitshn/event).",
    publishedBy: "place",
  }),
  "action.failed": defineEvent({
    payload: Schema.Struct({
      action: Text,
      kind: Schema.Literals(["command", "http"]),
      consecutiveFailures: Count,
      /** The `http` Action got 401 or 403: its key is wrong or ended, so it fails at once. */
      authError: Schema.Boolean,
      /** Why the last run failed, without any secret of the card and never the answer body; null when none. */
      error: Schema.NullOr(Text),
    }),
    level: "control",
    version: 1,
    description:
      "An Action of the card that runs on a schedule or a trigger started failing: at once on 401 or 403, else after 2 failed runs in a row.",
    publishedBy: "kernel",
  }),
  "action.recovered": defineEvent({
    payload: Schema.Struct({ action: Text, kind: Schema.Literals(["command", "http"]) }),
    level: "control",
    version: 1,
    description: "An Action of the card that was failing passed again.",
    publishedBy: "kernel",
  }),
  "value.expiring": defineEvent({
    payload: Schema.Struct({ cardId: CardId, key: Text, expiresAt: Time, daysLeft: Count }),
    level: "control",
    version: 1,
    description:
      "A key of the card with an expiresAt in values_meta entered its warning time (warnBeforeDays, 14 by default), or has 24 hours left.",
    publishedBy: "kernel",
    namesKey: true,
  }),
  "value.expired": defineEvent({
    payload: Schema.Struct({ cardId: CardId, key: Text, expiresAt: Time }),
    level: "control",
    version: 1,
    description: "A key of the card reached the expiresAt of its values_meta.",
    publishedBy: "kernel",
    namesKey: true,
  }),
  "accounts.logged_out": defineEvent({
    payload: Schema.Struct({ cardId: CardId, slotId: Text, provider: Text }),
    level: "control",
    version: 1,
    description: "A managed account slot on the card lost its login and needs sign-in.",
    publishedBy: "place",
  }),
  "accounts.stale": defineEvent({
    payload: Schema.Struct({ cardId: CardId, slotId: Text, provider: Text }),
    level: "control",
    version: 1,
    description:
      "A managed account slot on the card passed its stale threshold without a successful refresh.",
    publishedBy: "place",
  }),
  "accounts.expiring": defineEvent({
    payload: Schema.Struct({ cardId: CardId, slotId: Text, provider: Text, expiresAt: Schema.NullOr(Time) }),
    level: "control",
    version: 1,
    description: "A managed account slot's refresh session is approaching expiry.",
    publishedBy: "place",
  }),
  "accounts.ready": defineEvent({
    payload: Schema.Struct({ cardId: CardId, slotId: Text, provider: Text }),
    level: "control",
    version: 1,
    description: "A managed account slot on the card signed in or recovered.",
    publishedBy: "place",
  }),
};

type BuiltInEvents = typeof BUILT_IN_EVENTS;
export type EventType = keyof BuiltInEvents;
export type EventPayload<E extends EventType> = BuiltInEvents[E]["payload"]["Type"];
/** The registry of every event type. Today it is the built-in events. */
export const EventRegistry: { readonly [E in EventType]: EventDef<BuiltInEvents[E]["payload"]> } =
  BUILT_IN_EVENTS;
export const EVENT_TYPES = Object.keys(BUILT_IN_EVENTS) as EventType[];
export const isEventType = (type: string): type is EventType => Object.hasOwn(BUILT_IN_EVENTS, type);

/** The `ops` entry of a Wire that grants an event: `event:<type>`. */
export const eventOpName = (type: EventType) => `${EVENT_PREFIX}${type}`;

/** Whether an event names an upload, so that a handler on a machine gets its file. */
export const namesUpload = (type: EventType): boolean => EventRegistry[type].namesUpload === true;

/** Whether an event is about a commit of a GitHub repo, so that a command gets a checkout of it. */
export const namesCommit = (type: EventType): boolean => type.startsWith("github.");

/** Whether an event is about one item, so that each one gets its run also after every machine was offline. */
export const namesItem = (type: EventType): boolean => EventRegistry[type].namesItem === true;

/** The top-level payload fields of an event, which `match` and a `key` of a subscription may name. */
export const eventFields = (type: EventType): readonly string[] =>
  Object.keys(BUILT_IN_EVENTS[type].payload.fields);

/**
 * One event as subscribers get it, in the shape of a CloudEvent. `source` and `id` name it once: a delivery of the same
 * pair to one subscription happens once. `causationId` is the delivery whose handler published it, and `depth` counts
 * that chain, so a loop stops (`MAX_EVENT_DEPTH`).
 */
export const EventEnvelopeSchema = Schema.Struct({
  id: Id,
  /** `kitshn` for the kernel, `place:<placeId>` for a machine. */
  source: Text,
  type: Schema.Literals(EVENT_TYPES),
  v: Schema.Int.check(Schema.isGreaterThan(0)),
  /** The card that the event is about. */
  subject: CardId,
  time: Time,
  /** The order of the events of one source. */
  seq: Count,
  causationId: Schema.NullOr(Id),
  depth: Count,
  data: Schema.Json,
});
export type EventEnvelope = typeof EventEnvelopeSchema.Type;

/** A delivery at this depth or deeper is a loop: kitshn dead-letters it instead of running its handler. */
export const MAX_EVENT_DEPTH = 4;

/** Decodes the payload of an event. Throws a `SchemaError` on data that does not match its type. */
export function decodeEventPayload<E extends EventType>(type: E, data: unknown): EventPayload<E> {
  const schema = BUILT_IN_EVENTS[type].payload as unknown as Schema.Decoder<EventPayload<E>>;
  return Schema.decodeUnknownSync(schema)(data);
}
