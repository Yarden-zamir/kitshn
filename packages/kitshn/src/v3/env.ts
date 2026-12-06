// The typed `env` of a compiled recipe (docs/internals/deploys.md K-808): each key is a secret of a `secret-store`, a
// value of a `value-store` with a typed default, or a literal. The CLI (`check`, `try`, `deploy`) and the Worker
// (`stores.check`, `stores.env`) check a value with these same functions, so they never disagree. Pure.
import { Schema } from "effect";

/** An environment variable name, as `stores.inject` hands keys to workloads. */
export const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const EnvKey = Schema.String.check(Schema.isPattern(ENV_KEY));
const StoreId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/));
const Description = Schema.String.check(Schema.isMaxLength(500));
/** The longest value that kitshn runs a `pattern` on; a longer value fails its check unrun. */
export const PATTERN_MAX_INPUT = 256;
/** The most variable-length quantifiers (`*`, `+`, `{n,}`, `{n,m}` with `n !== m`) a pattern may hold. */
const PATTERN_MAX_VARIABLE = 3;

/**
 * Why kitshn does not run a pattern, or null. The Worker runs patterns inside the Durable Object, so a pattern that
 * backtracks without bound (`^(a+)+$`) would stall it. It refuses a repeated group that holds a quantifier or a `|`,
 * a backreference, a lookaround, and more than a few variable-length quantifiers. It also refuses some safe patterns,
 * such as `^[a-z]+(\.[a-z]+)*$`; write those with a character class. Revisit if workerd gets a linear-time regex engine.
 */
export function patternProblem(pattern: string): string | null {
  try {
    new RegExp(pattern, "u");
  } catch {
    return "is no regular expression";
  }
  type Group = { quantified: boolean; alternation: boolean };
  const stack: Group[] = [{ quantified: false, alternation: false }];
  let variable = 0;
  /** The quantifier at `at`: its length, whether it repeats (anything but `?`), and whether its length varies. */
  const quantifierAt = (at: number): { length: number; repeats: boolean; variable: boolean } | null => {
    const char = pattern[at];
    const lazy = (length: number) => (pattern[at + length] === "?" ? length + 1 : length);
    if (char === "?") return { length: lazy(1), repeats: false, variable: false };
    if (char === "*" || char === "+") return { length: lazy(1), repeats: true, variable: true };
    if (char !== "{") return null;
    const close = pattern.indexOf("}", at);
    if (close === -1) return null;
    const body = pattern.slice(at + 1, close);
    const [low, high] = body.split(",");
    if (low === undefined || !/^[0-9]+$/.test(low) || (high !== undefined && !/^[0-9]*$/.test(high)))
      return null;
    const fixed = high === undefined || high === low;
    return { length: lazy(close - at + 1), repeats: true, variable: !fixed };
  };
  let at = 0;
  while (at < pattern.length) {
    const char = pattern[at]!;
    let atomEnd = at + 1;
    let group: Group | null = null;
    if (char === "\\") {
      const next = pattern[at + 1] ?? "";
      if (/[1-9]/.test(next) || next === "k") return "has a backreference";
      atomEnd = at + 2;
    } else if (char === "[") {
      let end = at + 1;
      if (pattern[end] === "^") end += 1;
      // In JS regexes `[]` and `[^]` are complete classes: an unescaped `]` always closes the class.
      while (end < pattern.length && pattern[end] !== "]") end += pattern[end] === "\\" ? 2 : 1;
      atomEnd = end + 1;
    } else if (char === "(") {
      if (/^\(\?<?[=!]/.test(pattern.slice(at, at + 4))) return "has a lookahead or lookbehind";
      stack.push({ quantified: false, alternation: false });
      // Skip the `(`, `(?:` or `(?<name>` that opens it; the RegExp above already checked its syntax.
      if (pattern[at + 1] !== "?") at += 1;
      else if (pattern[at + 2] === "<") at = pattern.indexOf(">", at) + 1;
      else at += 3;
      continue;
    } else if (char === ")") {
      group = stack.pop() ?? null;
      if (group === null || stack.length === 0) return "is no regular expression";
    } else if (char === "|") {
      stack.at(-1)!.alternation = true;
      at += 1;
      continue;
    }
    const quantifier = quantifierAt(atomEnd);
    const frame = stack.at(-1)!;
    if (quantifier !== null) {
      if (quantifier.repeats && group !== null && (group.quantified || group.alternation))
        return "repeats a group that holds a quantifier or a |, which can backtrack without bound";
      if (quantifier.variable) variable += 1;
      frame.quantified = true;
    }
    if (group !== null && group.quantified) frame.quantified = true;
    at = atomEnd + (quantifier?.length ?? 0);
  }
  if (variable > PATTERN_MAX_VARIABLE)
    return `has more than ${PATTERN_MAX_VARIABLE} variable-length quantifiers (*, +, {n,m})`;
  return null;
}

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
  /** A store card that gives the key, instead of the stores that the map binds to the app. */
  from: Schema.optionalKey(StoreId),
  /** The key in that store, when it differs from the env key. */
  key: Schema.optionalKey(EnvKey),
};

/** A secret: a `secret-store` key. It has no default and no literal preview value, so no secret lands in the recipe. */
export const SecretSpec = Schema.Struct({
  kind: Schema.Literal("secret"),
  ...common,
  minLength: Schema.optionalKey(Length),
  pattern: Schema.optionalKey(Pattern),
  /** `block`: previews never get it. `override`: previews get only its `preview:<KEY>` value. Absent: the store decides. */
  preview: Schema.optionalKey(Schema.Literals(["block", "override"])),
});
export type SecretSpec = typeof SecretSpec.Type;

/** A typed value of a `value-store`, with an optional default and preview value, both as text. */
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

/** The convention store of an app card for a kind of key. */
export const conventionStore = (cardId: string, kind: "secret" | "value") =>
  `${cardId}-${kind === "secret" ? "secrets" : "values"}`;

/** The store card kind that gives a kind of key. */
export const storeKindOf = (kind: "secret" | "value") => (kind === "secret" ? "secret-store" : "value-store");

const DECIMAL = /^-?[0-9]{1,15}$/;

/** Why a value breaks its spec, or null. The message never repeats the value, so a secret stays out of it. */
export function envValueProblem(spec: SecretSpec | ValueSpec, value: string): string | null {
  if (spec.minLength !== undefined && value.length < spec.minLength)
    return `needs at least ${spec.minLength} characters, has ${value.length}`;
  if (spec.kind === "value" && spec.maxLength !== undefined && value.length > spec.maxLength)
    return `takes at most ${spec.maxLength} characters, has ${value.length}`;
  if (spec.pattern !== undefined) {
    // The schema refuses such a pattern already; this guards a spec that skipped its decoder.
    const problem = patternProblem(spec.pattern);
    if (problem !== null) return `has a pattern that kitshn does not run: it ${problem}`;
    if (value.length > PATTERN_MAX_INPUT)
      return `has ${value.length} characters, and kitshn checks a pattern on at most ${PATTERN_MAX_INPUT}`;
    if (!new RegExp(spec.pattern, "u").test(value)) return `does not match ${spec.pattern}`;
  }
  if (spec.kind === "secret") return null;
  switch (spec.type) {
    case "string":
      return null;
    case "int": {
      if (!DECIMAL.test(value)) return "is not an integer";
      const number = Number(value);
      if (spec.min !== undefined && number < spec.min) return `is below ${spec.min}`;
      if (spec.max !== undefined && number > spec.max) return `is above ${spec.max}`;
      return null;
    }
    case "bool":
      return value === "true" || value === "false" ? null : "is not true or false";
    case "oneOf":
      return (spec.values ?? []).includes(value) ? null : `is not one of ${(spec.values ?? []).join(", ")}`;
    case "url":
      return URL.canParse(value) && ["http:", "https:"].includes(new URL(value).protocol)
        ? null
        : "is not an http or https URL";
  }
}

/** A short text of the rules of a key, such as `min 16` or `1..100`, for diagnostics and the map. */
export function envConstraint(spec: EnvSpec): string {
  if (spec.kind === "literal") return "constant";
  const parts: string[] = [];
  if (spec.kind === "value") {
    if (spec.type === "oneOf") parts.push(`oneOf ${(spec.values ?? []).join("|")}`);
    else if (spec.type === "int")
      parts.push(
        spec.min !== undefined || spec.max !== undefined ? `${spec.min ?? ""}..${spec.max ?? ""}` : "int",
      );
    else parts.push(spec.type);
    if (spec.maxLength !== undefined) parts.push(`max ${spec.maxLength}`);
  }
  if (spec.minLength !== undefined) parts.push(`min ${spec.minLength}`);
  if (spec.pattern !== undefined) parts.push(spec.pattern);
  if (spec.optional === true) parts.push("optional");
  return parts.join(", ") || spec.kind;
}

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
