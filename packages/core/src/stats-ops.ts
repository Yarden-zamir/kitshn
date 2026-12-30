// The read ops of machine metrics (docs/v3/architecture.md section 4): `compose.stats` and `place.stats`. The daemon
// keeps 24 hours of samples in memory and answers a `stats` request; the Worker joins the deploys of the window from
// `jobs`. Both are `read` ops, so they write nothing and run during a Pause. The daemon answer schemas live here too,
// so the Worker decodes what the daemon sends with the same shapes that the op answers.
import { Effect, Option, Schema } from "effect";
import {
  CARD_ISSUE_COMMAND_MAX,
  CARD_ISSUE_DETAIL_MAX,
  CARD_ISSUE_STEP_MAX,
  CARD_ISSUE_STEPS_MAX,
  CARD_PROBLEMS,
  ISSUE_KIND_PATTERN,
  ISSUE_SEVERITIES,
  PREVIEW_LIMIT_MODES,
  STATS_DEFAULT_POINTS,
  STATS_DEFAULT_WINDOW,
  STATS_MAX_POINTS,
  STATS_MIN_POINTS,
  STATS_WINDOW_NAMES,
} from "./health.ts";
import { TARGET, decides, details, type Shows } from "./ask-inputs.ts";
import { JOB_STATES } from "./jobs.ts";
import { CardIdSchema as CardId, TimeSchema as Time } from "./ops.ts";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Bytes = Schema.Number.check(Schema.isGreaterThanOrEqualTo(0));
const Percent = Schema.Number.check(Schema.isGreaterThanOrEqualTo(0));
const Name = Schema.String.check(Schema.isMaxLength(256));
const StatsWindowSchema = Schema.Literals(STATS_WINDOW_NAMES);
const MaxPoints = Schema.Int.check(
  Schema.isBetween({ minimum: STATS_MIN_POINTS, maximum: STATS_MAX_POINTS }),
);

/** One bucket of a machine. `cpuPct` and `memUsedBytes` are the highest sample of the bucket; disk is its last. */
export const PlaceSampleSchema = Schema.Struct({
  at: Time,
  cpuPct: Percent,
  memUsedBytes: Bytes,
  diskUsedBytes: Bytes,
  diskTotalBytes: Bytes,
});
/** One bucket of a Compose app: the sum of its containers. `memLimitBytes` is 0 when no container has a limit. */
export const ComposeSampleSchema = Schema.Struct({
  at: Time,
  cpuPct: Percent,
  memUsedBytes: Bytes,
  memLimitBytes: Bytes,
});
/** The last state of one container of a Compose app, from `docker inspect` and `docker stats`. */
export const ContainerSnapshotSchema = Schema.Struct({
  name: Name,
  service: Schema.NullOr(Name),
  state: Name,
  health: Schema.NullOr(Name),
  restarts: Count,
  exitCode: Schema.NullOr(Schema.Int),
  oomKilled: Schema.Boolean,
  startedAt: Schema.NullOr(Time),
  cpuPct: Percent,
  memUsedBytes: Bytes,
  memLimitBytes: Bytes,
});
export const CardHealthSchema = Schema.Struct({
  state: Schema.Literals(CARD_PROBLEMS),
  since: Time,
  service: Schema.NullOr(Name),
  restarts: Count,
  exitCode: Schema.NullOr(Schema.Int),
});
/**
 * Nothing that ends a line, that turns the direction of the text around it, or that nobody sees. The joiners inside a
 * word or an emoji stay. A pile of marks on one letter would cover the lines above it.
 */
const HIDDEN =
  /[\p{Cc}\u00ad\u061c\u115f\u1160\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0\u{e0000}-\u{e007f}]|\p{M}{5}/u;
const READABLE = /[\p{L}\p{N}]/u;
const CardIssueAdviceSchema = Schema.Struct({
  steps: Schema.Array(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(CARD_ISSUE_STEP_MAX),
      Schema.makeFilter((text: string) => !HIDDEN.test(text) && READABLE.test(text), {
        expected: "plain text with no hidden characters",
      }),
    ),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(CARD_ISSUE_STEPS_MAX)),
  /** One line of ordinary letters and signs, so what somebody reads is what they paste. */
  command: Schema.optionalKey(
    Schema.NullOr(
      Schema.String.check(
        Schema.isMaxLength(CARD_ISSUE_COMMAND_MAX),
        Schema.isPattern(/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/),
      ),
    ),
  ),
});
export const CardIssueSchema = Schema.Struct({
  kind: Schema.String.check(Schema.isPattern(ISSUE_KIND_PATTERN)),
  severity: Schema.Literals(ISSUE_SEVERITIES),
  slotId: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,39}$/)))),
  since: Time,
  expiresAt: Schema.optionalKey(Schema.NullOr(Time)),
  detail: Schema.optionalKey(
    Schema.NullOr(
      Schema.String.check(
        Schema.isMaxLength(CARD_ISSUE_DETAIL_MAX),
        Schema.makeFilter((text: string) => !/\p{Cc}/u.test(text), {
          expected: "plain text with no control characters",
        }),
      ),
    ),
  ),
  // The problem counts more than its advice, so advice that breaks a limit is none, and the report stays.
  advice: Schema.optionalKey(
    Schema.NullOr(CardIssueAdviceSchema).pipe(Schema.catchDecoding(() => Effect.succeed(Option.some(null)))),
  ),
});
/**
 * K-906: the shared cap of the previews of one app, as the daemon applies it. `group` is the app card. In
 * `compose-divided` mode the daemon splits the cap evenly across the previews that run (`effective`), and `warning`
 * says so; null in a cgroup mode, which caps the group as a whole.
 */
export const PreviewLimitsViewSchema = Schema.Struct({
  group: CardId,
  cpus: Schema.NullOr(Schema.Number),
  memoryBytes: Schema.NullOr(Bytes),
  mode: Schema.Literals(PREVIEW_LIMIT_MODES),
  effective: Schema.Struct({ cpus: Schema.NullOr(Schema.Number), memoryBytes: Schema.NullOr(Bytes) }),
  warning: Schema.NullOr(Schema.String),
});
/** A deploy of the card in the window, from `jobs`. */
export const DeployMarkerSchema = Schema.Struct({
  jobId: Schema.String,
  at: Time,
  endedAt: Schema.NullOr(Time),
  state: Schema.Literals(JOB_STATES),
});

/** The daemon's answer to `stats` for a machine. */
export const PlaceStatsDataSchema = Schema.Struct({
  intervalMs: Count,
  cpuCores: Count,
  memTotalBytes: Bytes,
  samples: Schema.Array(PlaceSampleSchema),
});
/** The daemon's answer to `stats` for a Compose app. */
export const ComposeStatsDataSchema = Schema.Struct({
  intervalMs: Count,
  samples: Schema.Array(ComposeSampleSchema),
  containers: Schema.Array(ContainerSnapshotSchema),
  health: Schema.NullOr(CardHealthSchema),
  previewLimits: Schema.NullOr(PreviewLimitsViewSchema),
});

const defaultTo = <S extends Schema.Top>(schema: S, value: S["Encoded"]) =>
  schema.pipe(Schema.withDecodingDefaultKey(Effect.succeed(value)));

const StatsInput = Schema.Struct({
  cardId: CardId,
  window: defaultTo(StatsWindowSchema, STATS_DEFAULT_WINDOW),
  maxPoints: defaultTo(MaxPoints, STATS_DEFAULT_POINTS),
});

const STATS_SHOWS = {
  cardId: TARGET,
  window: decides("Of the last"),
  maxPoints: details("Points at most"),
} satisfies Shows<typeof StatsInput.Type>;

/** A stats op: `view` on a card of the `target` kind. Every stats op reads only. */
export interface StatsOpDef<I extends Schema.Top, O extends Schema.Top> {
  readonly input: I;
  readonly output: O;
  readonly level: "view";
  readonly target: "place" | "compose";
  readonly description: string;
  readonly read: true;
  /** Where each input stands on the page of the request. */
  readonly shows: Shows<I["Type"]>;
}

const defineStatsOp = <I extends Schema.Top, O extends Schema.Top>(def: StatsOpDef<I, O>) => def;

export const statsOps = {
  "compose.stats": defineStatsOp({
    input: StatsInput,
    output: Schema.Struct({
      cardId: CardId,
      placeId: CardId,
      window: StatsWindowSchema,
      ...ComposeStatsDataSchema.fields,
      deploys: Schema.Array(DeployMarkerSchema),
    }),
    level: "view",
    target: "compose",
    description:
      "Read the CPU and memory of a Compose app over 1h, 6h or 24h (default 6h), its containers, its health, the limit of its previews and its deploys in the window.",
    read: true,
    shows: STATS_SHOWS,
  }),
  "place.stats": defineStatsOp({
    input: StatsInput,
    output: Schema.Struct({
      cardId: CardId,
      window: StatsWindowSchema,
      ...PlaceStatsDataSchema.fields,
      deploys: Schema.Array(DeployMarkerSchema),
    }),
    level: "view",
    target: "place",
    description:
      "Read the CPU, memory and disk of a machine over 1h, 6h or 24h (default 6h), and the deploys on it in the window.",
    read: true,
    shows: STATS_SHOWS,
  }),
};

type StatsOps = typeof statsOps;
export type StatsOpName = keyof StatsOps;
export type StatsOpInput<K extends StatsOpName> = StatsOps[K]["input"]["Type"];
/** What a client sends: optional fields with a default may be left out. */
export type StatsOpRequest<K extends StatsOpName> = StatsOps[K]["input"]["Encoded"];
export type StatsOpOutput<K extends StatsOpName> = StatsOps[K]["output"]["Type"];
export type PlaceSample = typeof PlaceSampleSchema.Type;
export type ComposeSample = typeof ComposeSampleSchema.Type;
export type ContainerSnapshot = typeof ContainerSnapshotSchema.Type;
export type PreviewLimitsView = typeof PreviewLimitsViewSchema.Type;
export type DeployMarker = typeof DeployMarkerSchema.Type;
export type PlaceStatsData = typeof PlaceStatsDataSchema.Type;
export type ComposeStatsData = typeof ComposeStatsDataSchema.Type;

export const statsOpNames = Object.keys(statsOps) as StatsOpName[];
export const isStatsOpName = (name: string): name is StatsOpName => Object.hasOwn(statsOps, name);

/** Decodes the input of a stats op. Throws a `SchemaError` on input that does not match. */
export function decodeStatsOpInput<K extends StatsOpName>(name: K, input: unknown): StatsOpInput<K> {
  const schema: Schema.Decoder<StatsOpInput<K>> = statsOps[name].input;
  return Schema.decodeUnknownSync(schema)(input);
}
