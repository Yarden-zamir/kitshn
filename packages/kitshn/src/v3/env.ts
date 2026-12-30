// The typed `env` of a compiled recipe (docs/internals/deploys.md K-808): each key is a sealed secret of a card, a
// plain value of a card with a typed default, or a literal. The CLI (`check`, `try`, `deploy`) and the Worker
// (`stores.check`, `stores.env`) check a value with these same functions, so they never disagree. Pure.
import { REQUEST_ID } from "@kitshn/core/client";
import { Schema } from "effect";
import { ENV_KEY, envValueProblem, patternProblem } from "./env-rules.ts";

export {
  ENV_KEY,
  PATTERN_MAX_INPUT,
  conventionStore,
  envConstraint,
  envValueProblem,
  patternProblem,
} from "./env-rules.ts";

const EnvKey = Schema.String.check(Schema.isPattern(ENV_KEY));
/** The id of a card, as the Worker makes and takes it. */
const StoreId = Schema.String.check(Schema.isPattern(REQUEST_ID));
const Description = Schema.String.check(Schema.isMaxLength(500));
const Pattern = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(256),
  Schema.makeFilter((pattern) => {
    const problem = patternProblem(pattern);
    return problem === null ? undefined : `the pattern ${problem}`;
  }),
);
const Length = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 32 * 1024 }));
/** A store value, as the `stores` plugin keeps it. */
const StoreText = Schema.String.check(Schema.isMaxLength(32 * 1024));

const common = {
  description: Schema.optionalKey(Description),
  optional: Schema.optionalKey(Schema.Boolean),
  /**
   * A card that gives the key, for a key that several apps or the previews share. Without it, the app takes the key from
   * the stores that the map binds to it, and last from its own card.
   */
  from: Schema.optionalKey(StoreId),
  /** The key in that store, when it differs from the env key. */
  key: Schema.optionalKey(EnvKey),
};

/** A secret: a sealed key of a card. It has no default and no literal preview value, so no secret lands in the recipe. */
export const SecretSpec = Schema.Struct({
  kind: Schema.Literal("secret"),
  ...common,
  minLength: Schema.optionalKey(Length),
  pattern: Schema.optionalKey(Pattern),
  /** `block`: previews never get it. `override`: previews get only its `preview:<KEY>` value. Absent: the store decides. */
  preview: Schema.optionalKey(Schema.Literals(["block", "override"])),
});
export type SecretSpec = typeof SecretSpec.Type;

/** A typed plain value of a card, with an optional default and preview value, both as text. */
export const ValueSpec = Schema.Struct({
  kind: Schema.Literal("value"),
  type: Schema.Literals(["string", "int", "bool", "oneOf", "url"]),
  ...common,
  default: Schema.optionalKey(StoreText),
  /** `block`: previews never get it. `{ value }`: previews get this value. Absent: as in production. */
  preview: Schema.optionalKey(Schema.Union([Schema.Literal("block"), Schema.Struct({ value: StoreText })])),
  min: Schema.optionalKey(Schema.Int),
  max: Schema.optionalKey(Schema.Int),
  values: Schema.optionalKey(
    Schema.Array(StoreText.check(Schema.isMinLength(1))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(100),
      Schema.isUnique(),
    ),
  ),
  minLength: Schema.optionalKey(Length),
  maxLength: Schema.optionalKey(Length),
  pattern: Schema.optionalKey(Pattern),
});
export type ValueSpec = typeof ValueSpec.Type;

/** A constant that the recipe computed: it goes to the app as is, and never to a store. */
export const LiteralSpec = Schema.Struct({ kind: Schema.Literal("literal"), value: StoreText });

export const EnvSpec = Schema.Union([SecretSpec, ValueSpec, LiteralSpec]);
export type EnvSpec = typeof EnvSpec.Type;
export const EnvSchema = Schema.Record(EnvKey, EnvSpec).check(Schema.isMaxProperties(100));
export type EnvSchema = typeof EnvSchema.Type;

/**
 * The store bindings that the map owns on an app card (`envBindings` of its body): the store cards wired to it, a pin
 * for a key that two of them give, a key that comes from another key of a store, and the convention stores turned off.
 */
export const EnvBindings = Schema.Struct({
  stores: Schema.optionalKey(Schema.Array(StoreId).check(Schema.isMaxLength(20), Schema.isUnique())),
  pins: Schema.optionalKey(Schema.Record(EnvKey, StoreId)),
  aliases: Schema.optionalKey(Schema.Record(EnvKey, Schema.Struct({ storeId: StoreId, key: EnvKey }))),
  /** True: the stores `<cardId>-secrets` and `<cardId>-values` give nothing to this app. */
  noConvention: Schema.optionalKey(Schema.Boolean),
});
export type EnvBindings = typeof EnvBindings.Type;

/** What a write takes out of the bindings. All that it does not name stays: whoever writes can see only a part of them. */
export const BindingsRemoved = Schema.Struct({
  stores: EnvBindings.fields.stores,
  /** The pin and the alias of these keys. */
  keys: Schema.optionalKey(Schema.Array(EnvKey)),
});
export type BindingsRemoved = typeof BindingsRemoved.Type;

/** Every problem of an env schema that its decoder cannot see. */
export function envSchemaIssues(env: EnvSchema): { readonly key: string; readonly message: string }[] {
  const issues: { key: string; message: string }[] = [];
  for (const [key, spec] of Object.entries(env)) {
    if (spec.kind !== "value") continue;
    if (spec.type === "oneOf" && spec.values === undefined)
      issues.push({ key, message: "value.oneOf needs its values." });
    if (spec.min !== undefined && spec.max !== undefined && spec.min > spec.max)
      issues.push({ key, message: "min is above max." });
    for (const [what, text] of [
      ["default", spec.default],
      ["preview value", typeof spec.preview === "object" ? spec.preview.value : undefined],
    ] as const) {
      if (text === undefined) continue;
      const problem = envValueProblem(spec, text);
      if (problem !== null) issues.push({ key, message: `The ${what} ${problem}.` });
    }
  }
  return issues;
}

/**
 * The value that a key gets from local sources (`kitshn try`, the `KITSHN_<KEY>` fallback of a deploy), after its
 * default, with the reason when it has none or a wrong one. A missing optional key is fine and gets nothing.
 */
export function localEnvValue(
  spec: EnvSpec,
  given: string | undefined,
  preview: boolean,
): { readonly value: string | null } | { readonly problem: string } {
  if (spec.kind === "literal") return { value: spec.value };
  if (preview && spec.preview === "block") return { value: null };
  // A preview gets only the `preview:<KEY>` value of a store, never the production value of a param.
  if (preview && spec.kind === "secret" && spec.preview === "override")
    return spec.optional === true
      ? { value: null }
      : { problem: "needs its preview value (preview:<KEY>) in a store; a preview never gets its param" };
  if (preview && spec.kind === "value" && typeof spec.preview === "object")
    return { value: spec.preview.value };
  const value = given ?? (spec.kind === "value" ? spec.default : undefined);
  if (value === undefined) return spec.optional === true ? { value: null } : { problem: "is missing" };
  const problem = envValueProblem(spec, value);
  return problem === null ? { value } : { problem };
}
