// The pure rules of the typed `env` (docs/internals/deploys.md K-808), with no `effect`: the value checks, the
// constraint text, the convention stores and the key statuses. env.ts and context.ts re-export them, and the map UI
// imports this file directly, so the CLI, the Worker and the UI never disagree on a value.
import type { SecretSpec, ValueSpec, EnvSpec } from "./env.ts";

/** An environment variable name, as `secrets.inject` hands keys to workloads. */
export const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** The convention store of an app card for a kind of key. */
export const conventionStore = (cardId: string, kind: "secret" | "value") =>
  `${cardId}-${kind === "secret" ? "secrets" : "values"}`;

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

/**
 * The state of one env key:
 * - `valid`: a store gives a value that fits. `default`: no store gives it, the recipe default does. `constant`: a literal.
 * - `missing`: nothing gives it. `optional`: nothing gives it and the app deploys without it.
 * - `invalid`: the value breaks the rules of the key. `ambiguous`: two wired stores give it and no pin says which.
 * - `wrong-kind`: the store of `from` or of a binding is of the other store kind.
 * - `hidden`: it comes, or may come, from a store that the caller may not use or see, so kitshn checks nothing of it and
 *   tells nothing of a store that the caller does not see.
 * - `preview-off`: previews get no value (`preview: false`, or the store keeps it out with no preview value).
 * - `given`: no store gives it, and a `KITSHN_<KEY>` param of the deploy does, whose value kitshn does not hold.
 */
export const KEY_STATUSES = [
  "valid",
  "default",
  "constant",
  "missing",
  "optional",
  "invalid",
  "ambiguous",
  "wrong-kind",
  "hidden",
  "preview-off",
  "given",
] as const;
export type KeyStatus = (typeof KEY_STATUSES)[number];

/**
 * A bag of the recipe gives an optional key today, so the card of the app does not. A key that the app needs must have
 * a source of its own (K-808), so a bag does not count for it.
 */
export const givenByBag = (spec: EnvSpec, key: string, bags: Readonly<Record<string, string>>) =>
  spec.kind !== "literal" && spec.optional === true && Object.hasOwn(bags, key);

/** How a key found its store. `own`: on the Card of the app itself, the last place. */
export const KEY_VIA = ["from", "alias", "pin", "wired", "convention", "own"] as const;

/** A key status that stops a deploy of that mode. */
export const blocks = (status: KeyStatus) =>
  status === "missing" || status === "invalid" || status === "ambiguous" || status === "wrong-kind";
