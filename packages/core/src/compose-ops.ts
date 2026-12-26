// The op contracts of safe Compose deploys (#384): `compose.restart` and `compose.rollback` (machine ops of the
// `compose` plugin) and `deploy.redeploy` (a kernel op of the `deploy` plugin), with the release record that a deploy
// Job keeps (`DeployMetaSchema`) and the state of an app card (`CardDeployStateSchema`, `CardConfigDriftSchema`). The MCP server lists
// the machine ops as static tools; the CLI and the UI import the types through `@kitshn/core/client`.
import type { CardAlone } from "./exec-ops.ts";
import { Schema } from "effect";
import {
  COMMIT_SHA,
  HEALTHCHECK_LIMITS,
  COMPOSE_RESTART_ASK,
  COMPOSE_ROLLBACK_ASK,
  DEPLOY_REDEPLOY_ASK,
  DEPLOY_SLOTS,
  DEPLOY_STRATEGIES,
  IMAGE_DIGEST,
  RELEASE_TAG,
} from "./deploys.ts";
import { BY_CALL, type After, type AskTemplate } from "./ask.ts";
import {
  MASKS,
  TARGET,
  always,
  deciding,
  decides,
  namesOf,
  parts,
  releaseText,
  said,
  type AskNames,
  type Said,
  type Shows,
  targetOf,
} from "./ask-inputs.ts";
import type { Level } from "./model.ts";
import { CardIdSchema as CardId, TimeSchema as Time } from "./ops.ts";

const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
export const ReleaseTagSchema = Schema.String.check(Schema.isPattern(RELEASE_TAG));
export const CommitShaSchema = Schema.String.check(Schema.isPattern(COMMIT_SHA));
export const ImageDigestSchema = Schema.String.check(Schema.isPattern(IMAGE_DIGEST));
export const DeployStrategySchema = Schema.Literals(DEPLOY_STRATEGIES);
export const DeploySlotSchema = Schema.Literals(DEPLOY_SLOTS);
/** How a Compose app checks that a new slot serves (`compose.healthcheck` of a recipe). */
export const HealthcheckSchema = Schema.Struct({
  /** An HTTP path that answers 200 to 399. Missing: kitshn only checks that the socket or port takes a connection. */
  path: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\/[\x21-\x7e]{0,511}$/))),
  timeoutMs: Schema.optionalKey(
    Schema.Int.check(
      Schema.isBetween({
        minimum: HEALTHCHECK_LIMITS.timeoutMs.min,
        maximum: HEALTHCHECK_LIMITS.timeoutMs.max,
      }),
    ),
  ),
  intervalMs: Schema.optionalKey(
    Schema.Int.check(
      Schema.isBetween({
        minimum: HEALTHCHECK_LIMITS.intervalMs.min,
        maximum: HEALTHCHECK_LIMITS.intervalMs.max,
      }),
    ),
  ),
});
const ServiceName = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/));
/** The values that a rollback starts the release with. They go to `docker compose` only, never to disk. */
const Env = Schema.Record(Schema.String, Schema.String.check(Schema.isMaxLength(32_768))).check(
  Schema.isMaxProperties(200),
);

/**
 * What one deploy, rollback or restart left running, as the daemon reports it and the Job keeps it in `progress`.
 * `retainedReleases`: the releases that the machine still keeps for rollback after this Job, newest first.
 */
export const DeployMetaSchema = Schema.Struct({
  releaseTag: ReleaseTagSchema,
  previousReleaseTag: Schema.NullOr(ReleaseTagSchema),
  commit: Schema.NullOr(CommitShaSchema),
  imageDigest: Schema.NullOr(ImageDigestSchema),
  strategy: DeployStrategySchema,
  slot: Schema.NullOr(DeploySlotSchema),
  retainedReleases: Schema.Array(ReleaseTagSchema).check(Schema.isMaxLength(20)),
});

/** `card.body.deploy`: the release that runs now, from the last Job that changed it. */
export const CardDeployStateSchema = Schema.Struct({
  activeRelease: ReleaseTagSchema,
  retainedReleases: Schema.Array(ReleaseTagSchema),
  strategy: DeployStrategySchema,
  commit: Schema.NullOr(CommitShaSchema),
  at: Time,
});

/** `card.body.configDrift`: a store that the app reads changed after its last deploy. Names stores, never values. */
export const CardConfigDriftSchema = Schema.Struct({
  since: Time,
  stores: Schema.Array(CardId).check(Schema.isMaxLength(50)),
});

const RedeployOutput = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("machine"), releaseTag: ReleaseTagSchema, jobId: Text }),
  Schema.Struct({ mode: Schema.Literal("github-dispatch"), repo: Text, branch: Text, url: Text }),
  Schema.Struct({ mode: Schema.Literal("cli-required"), command: Text }),
]);

/** The release that a rollback starts, also when the call names none and the machine takes the one before. */
export function releaseLine(tag: string | undefined, cardId: string, names: AskNames): Said {
  if (tag !== undefined) return said`Starts the release of: ${releaseText(tag)}`;
  const before = names.previousRelease(cardId);
  return before === null
    ? said`Starts the release before this one. kitshn does not know which one that is.`
    : said`Starts the release of: ${releaseText(before)}`;
}

export interface ComposeOpDef<I extends Schema.Top, O extends Schema.Top> {
  readonly input: I;
  readonly output: O;
  readonly level: Level;
  readonly cardAlone?: CardAlone;
  readonly description: string;
  readonly ask: AskTemplate;
  /** Where each input stands on the page of the request. */
  readonly shows: Shows<I["Type"]>;
  /** What an approval leaves behind. */
  readonly after: After<I["Type"]>;
}
const defineComposeOp = <I extends Schema.Top, O extends Schema.Top>(def: ComposeOpDef<I, O>) => def;

export const composeOps = {
  "compose.restart": defineComposeOp({
    input: Schema.Struct({ cardId: CardId, service: Schema.optionalKey(ServiceName) }),
    output: Schema.Struct({
      restarted: Schema.Literal(true),
      activeSlot: Schema.NullOr(DeploySlotSchema),
      releaseTag: Schema.NullOr(ReleaseTagSchema),
    }),
    level: "control",
    cardAlone: true,
    description:
      "Restart the running containers of a Compose app card (its active slot), or only one service. No rebuild.",
    ask: COMPOSE_RESTART_ASK,
    shows: {
      cardId: TARGET,
      service: decides("Restarts", (service: string | undefined) =>
        service === undefined ? said`every service of the app` : said`the service ${service}`,
      ),
    },
    after: BY_CALL,
  }),
  "compose.rollback": defineComposeOp({
    input: Schema.Struct({
      cardId: CardId,
      /** Missing: the release before the active one. */
      releaseTag: Schema.optionalKey(ReleaseTagSchema),
      /** Missing: kitshn reads the values from the stores of the app, which the caller must be able to use. */
      env: Schema.optionalKey(Env),
      /** The keys of `env` whose values the machine masks in the error of a failed rollout (K-1834). */
      secretKeys: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
    output: Schema.Struct({
      releaseTag: ReleaseTagSchema,
      previousReleaseTag: Schema.NullOr(ReleaseTagSchema),
      commit: Schema.NullOr(CommitShaSchema),
      imageDigest: Schema.NullOr(ImageDigestSchema),
      strategy: DeployStrategySchema,
      retainedReleases: Schema.Array(ReleaseTagSchema),
    }),
    level: "control",
    description:
      "Start a release that the machine kept (default: the one before the active release) with no rebuild. A blue-green app switches only after its health check passes.",
    ask: COMPOSE_ROLLBACK_ASK,
    shows: {
      cardId: TARGET,
      releaseTag: always(
        decides.line((tag: string | undefined, { cardId }: { readonly cardId: string }, names) =>
          releaseLine(tag, cardId, names),
        ),
      ),
      env: parts((env: Readonly<Record<string, string>> | undefined) =>
        env === undefined
          ? [deciding(said`The app gets the values that its keys have now.`)]
          : namesOf("Variables", env).map(deciding),
      ),
      secretKeys: MASKS,
    },
    after: BY_CALL,
  }),
  "deploy.redeploy": defineComposeOp({
    input: Schema.Struct({ cardId: CardId, rebuild: Schema.optionalKey(Schema.Boolean) }),
    output: RedeployOutput,
    level: "control",
    description:
      "Redeploy an app card with its current store values: on its machine from the active release when kitshn holds every key, else through its GitHub workflow, else it answers the CLI command to run.",
    ask: DEPLOY_REDEPLOY_ASK,
    shows: {
      cardId: TARGET,
      rebuild: decides.line((rebuild: boolean | undefined, input: unknown, names) => {
        const branch = names.branch(targetOf(input));
        const from = branch === null ? said`the default branch` : said`the branch ${branch}`;
        return rebuild === true
          ? said`Builds it again from its source: its GitHub workflow runs on ${from}.`
          : said`Starts the release that runs now again, with the values that its keys have now. When kitshn does not hold them all, its GitHub workflow builds it again from ${from}.`;
      }),
    },
    after: BY_CALL,
  }),
};

type ComposeOps = typeof composeOps;
export type ComposeOpName = keyof ComposeOps;
export type ComposeOpRequest<K extends ComposeOpName> = ComposeOps[K]["input"]["Encoded"];
export type DeployMeta = typeof DeployMetaSchema.Type;
export type CardDeployState = typeof CardDeployStateSchema.Type;
export type CardConfigDrift = typeof CardConfigDriftSchema.Type;
export type RedeployOutput = typeof RedeployOutput.Type;
export type HealthcheckSpec = typeof HealthcheckSchema.Type;
/** The compose ops that run on a machine, which the MCP server lists as static tools. */
export const COMPOSE_MACHINE_OPS = [
  "compose.restart",
  "compose.rollback",
] as const satisfies readonly ComposeOpName[];
