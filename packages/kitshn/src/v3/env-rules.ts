// The pure rules of the typed `env` (docs/internals/deploys.md K-808), with no `effect`: the value checks, the
// constraint text, the convention stores and the key statuses. env.ts and context.ts re-export them, and the map UI
// imports this file directly, so the CLI, the Worker and the UI never disagree on a value.
import type { SecretSpec, ValueSpec, EnvSpec } from "./env.ts";

/** An environment variable name, as `stores.inject` hands keys to workloads. */
export const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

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
  if (spec.pattern !== undefined && !new RegExp(spec.pattern, "u").test(value))
    return `does not match ${spec.pattern}`;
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
 * - `hidden`: a store gives it, but the caller may not use that store, so kitshn checks only that it is there.
 * - `preview-off`: previews get no value (`preview: false`, or the store keeps it out with no preview value).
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
] as const;
export type KeyStatus = (typeof KEY_STATUSES)[number];

/** How a key found its store. */
export const KEY_VIA = ["from", "alias", "pin", "wired", "convention"] as const;

/** A key status that stops a deploy of that mode. */
export const blocks = (status: KeyStatus) =>
  status === "missing" || status === "invalid" || status === "ambiguous" || status === "wrong-kind";
