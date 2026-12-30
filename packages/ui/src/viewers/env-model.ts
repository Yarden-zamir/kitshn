// The pure parts of the Env & Stores panel: the words and tones of each key status, the impact of a change of
// bindings, the value generator and the edits of `EnvBindings`. The statuses come from `stores.check`; the panel
// never decides one itself, so it shows what the next deploy will see.
import { SECRET_STORE, VALUE_STORE } from "./stores.ts";
import {
  blocks,
  envValueProblem,
  type AppEnvCheck,
  type EnvBindings,
  type EnvSpec,
  type KeyCheck,
  type KeyStatus,
  type SecretSpec,
  type ValueSpec,
} from "@kitshn/edge/store-env";
import type { TagTone } from "../primitives/Tag.tsx";

export type EnvMode = "prod" | "preview";
export type TypedSpec = SecretSpec | ValueSpec;

/** `Record` makes the compiler fail when the Worker adds a status. */
export const STATUS: Record<KeyStatus, { readonly text: string; readonly tone: TagTone }> = {
  valid: { text: "Valid", tone: "green" },
  default: { text: "Default", tone: "info" },
  constant: { text: "Constant", tone: "violet" },
  missing: { text: "Missing", tone: "coral" },
  optional: { text: "Unset", tone: "plain" },
  invalid: { text: "Invalid", tone: "coral" },
  ambiguous: { text: "Ambiguous", tone: "warning" },
  "wrong-kind": { text: "Wrong kind", tone: "coral" },
  hidden: { text: "Hidden", tone: "stone" },
  "preview-off": { text: "Preview off", tone: "stone" },
  given: { text: "Workflow", tone: "info" },
};

export const statusIn = (key: KeyCheck, mode: EnvMode): KeyStatus =>
  mode === "prod" ? key.status : key.previewStatus;
export const messageIn = (key: KeyCheck, mode: EnvMode): string | null =>
  mode === "prod" ? key.message : key.previewMessage;

/** The keys that need the viewer in a mode: those that stop that deploy. */
export function problemKeys(check: AppEnvCheck, mode: EnvMode): readonly string[] {
  return mode === "prod" ? check.blocksDeploy : check.breaksPreviews;
}

/** Keys that work in production and still break previews: the second line of the summary. */
export const previewOnly = (check: AppEnvCheck) =>
  check.breaksPreviews.filter((key) => !check.blocksDeploy.includes(key));

/** The store kind that gives a kind of key, as the Worker names it. */
export const storeKindFor = (kind: "secret" | "value") => (kind === "secret" ? SECRET_STORE : VALUE_STORE);

/** What a change of bindings does to each key in production, as two `stores.check` answers show it. */
export interface Impact {
  readonly fixes: readonly string[];
  readonly breaks: readonly string[];
  readonly ambiguous: readonly string[];
}

export function impactOf(before: AppEnvCheck, after: AppEnvCheck): Impact {
  const was = new Map(before.keys.map((key) => [key.key, key.status]));
  const fixes: string[] = [];
  const breaks: string[] = [];
  const ambiguous: string[] = [];
  for (const key of after.keys) {
    const from = was.get(key.key);
    if (from === undefined || from === key.status) continue;
    if (key.status === "ambiguous") ambiguous.push(key.key);
    else if (blocks(from) && !blocks(key.status)) fixes.push(key.key);
    else if (!blocks(from) && blocks(key.status)) breaks.push(key.key);
  }
  return { fixes, breaks, ambiguous };
}

/** The short words of an impact, such as `fixes 1 · makes 1 ambiguous`; empty when nothing changes. */
export function impactWords(impact: Impact): string[] {
  return [
    impact.fixes.length > 0 && `fixes ${impact.fixes.length}`,
    impact.breaks.length > 0 && `breaks ${impact.breaks.length}`,
    impact.ambiguous.length > 0 && `makes ${impact.ambiguous.length} ambiguous`,
  ].filter((word): word is string => word !== false);
}

// ── bindings edits ───────────────────────────────────────────────────────────

const without = <T>(record: Readonly<Record<string, T>> | undefined, key: string) => {
  const { [key]: _gone, ...rest } = record ?? {};
  return rest;
};

export const attach = (bindings: EnvBindings, storeId: string): EnvBindings => ({
  ...bindings,
  stores: [...new Set([...(bindings.stores ?? []), storeId])],
});

/** Detach a wired store, or turn the convention stores off when `storeId` reached the app by name. */
export function detach(bindings: EnvBindings, storeId: string): EnvBindings {
  const wired = bindings.stores ?? [];
  if (!wired.includes(storeId)) return { ...bindings, noConvention: true };
  return { ...bindings, stores: wired.filter((each) => each !== storeId) };
}

export const pin = (bindings: EnvBindings, key: string, storeId: string): EnvBindings => ({
  ...bindings,
  pins: { ...bindings.pins, [key]: storeId },
});

/** Read `key` from `storeKey` of `storeId`; the store is attached too, as an alias needs it on the map. */
export const alias = (
  bindings: EnvBindings,
  key: string,
  storeId: string,
  storeKey: string,
): EnvBindings => ({
  ...bindings,
  aliases: { ...bindings.aliases, [key]: { storeId, key: storeKey } },
});

export const unalias = (bindings: EnvBindings, key: string): EnvBindings => ({
  ...bindings,
  aliases: without(bindings.aliases, key),
});

/** The call that leads from the bindings on the page to `next`. It names only what differs. */
export function bindingsChange(before: EnvBindings, next: EnvBindings) {
  const missing = (some: readonly string[] = [], all: readonly string[] = []) =>
    some.filter((each) => !all.includes(each));
  const keys = [before, next].flatMap(({ pins, aliases }) => Object.keys({ ...pins, ...aliases }));
  const at = ({ pins, aliases }: EnvBindings, key: string) => JSON.stringify([pins?.[key], aliases?.[key]]);
  const differ = [...new Set(keys)].filter((key) => at(before, key) !== at(next, key));
  const only = <T>(entries: Readonly<Record<string, T>> = {}) =>
    Object.fromEntries(Object.entries(entries).filter(([key]) => differ.includes(key)));
  return {
    bindings: {
      stores: missing(next.stores, before.stores),
      pins: only(next.pins),
      aliases: only(next.aliases),
      ...(before.noConvention !== next.noConvention && { noConvention: next.noConvention === true }),
    },
    remove: { stores: missing(before.stores, next.stores), keys: differ },
  };
}

// ── values ───────────────────────────────────────────────────────────────────

/** One line of the live checklist of an editor. `idle`: nothing typed yet. */
export interface CheckLine {
  readonly state: "idle" | "ok" | "bad";
  readonly text: string;
}

/** The rules of a key, each with its state for `value`. The same check as the Worker (`envValueProblem`). */
export function checklist(spec: TypedSpec, value: string): CheckLine[] {
  const idle = value === "";
  const problem = idle ? null : envValueProblem(spec, value);
  const line = (rule: TypedSpec, text: string): CheckLine => ({
    state: idle ? "idle" : envValueProblem(rule, value) === null ? "ok" : "bad",
    text,
  });
  const lines: CheckLine[] = [];
  if (spec.minLength !== undefined)
    lines.push(
      line(
        { kind: "secret", minLength: spec.minLength },
        `at least ${spec.minLength} characters${idle ? "" : ` (${value.length})`}`,
      ),
    );
  if (spec.pattern !== undefined)
    lines.push(line({ kind: "secret", pattern: spec.pattern }, `matches ${spec.pattern}`));
  if (spec.kind === "value" && spec.type === "int")
    lines.push({
      state: idle ? "idle" : problem === null ? "ok" : "bad",
      text:
        spec.min !== undefined || spec.max !== undefined
          ? `whole number ${spec.min ?? ""}..${spec.max ?? ""}`
          : "whole number",
    });
  if (spec.kind === "value" && spec.type === "url")
    lines.push({ state: idle ? "idle" : problem === null ? "ok" : "bad", text: "http or https URL" });
  if (lines.length === 0)
    lines.push({ state: idle ? "idle" : problem === null ? "ok" : "bad", text: "not empty" });
  return lines;
}

const randomText = (alphabet: string, length: number) =>
  [...crypto.getRandomValues(new Uint32Array(length))].map((n) => alphabet[n % alphabet.length]).join("");
const HEX = "0123456789abcdef";
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/**
 * A random value that passes the rules of a secret, or null when none of the shapes fits its pattern. It tries 64 hex
 * characters (a signing key), then 32 hex, then letters and digits at the minimum length or 32.
 */
export function generateSecret(spec: SecretSpec): { readonly value: string; readonly shape: string } | null {
  const shapes = [
    { value: randomText(HEX, 64), shape: "64 random hex characters" },
    { value: randomText(HEX, 32), shape: "32 random hex characters" },
    {
      value: randomText(ALNUM, Math.max(32, spec.minLength ?? 0)),
      shape: `${Math.max(32, spec.minLength ?? 0)} random letters and digits`,
    },
  ];
  return shapes.find((each) => envValueProblem(spec, each.value) === null) ?? null;
}

/** The type label of a key: `secret`, `value.int` or `literal`. */
export const typeLabel = (spec: EnvSpec): string =>
  spec.kind === "value" ? `value.${spec.type}` : spec.kind;

/** The preview rule of the recipe, as a short tag; null when previews get the production value. */
export function previewRule(spec: EnvSpec): string | null {
  if (spec.kind === "literal" || spec.preview === undefined) return null;
  if (spec.preview === "block") return "preview: off";
  if (spec.preview === "override") return "preview: override only";
  return `preview: "${spec.preview.value}"`;
}

/** Store keys that share a word of three letters or more with `key`: `MAIL_PASS` finds `SMTP_PASS`. */
export function similarKeys(key: string, storeKeys: readonly string[]): string[] {
  const words = key.split("_").filter((word) => word.length >= 3);
  return storeKeys.filter((each) => each !== key && each.split("_").some((word) => words.includes(word)));
}
