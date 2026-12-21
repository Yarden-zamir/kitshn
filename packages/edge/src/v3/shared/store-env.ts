// Where each typed env key of an app finds its value (docs/internals/deploys.md K-808), for `stores.check`,
// `stores.env` and `stores.consumers`: an explicit `from`, a map alias, a pin, the store cards wired to the app card,
// then the convention stores `<cardId>-secrets` and `<cardId>-values`. A key that none of them gives falls back to the
// `KITSHN_<KEY>` params of the deploy, then to its default. The answers name stores and keys, never a value. It holds
// no `effect`, so the map demo runs this same resolver (`@kitshn/edge/store-env`).
import type { CardId } from "@kitshn/core";
import type { AppEnvCheck, KeyCheck, KeySource } from "../../../../kitshn/src/v3/context.ts";
import type { EnvBindings, EnvSchema, EnvSpec } from "../../../../kitshn/src/v3/env.ts";
import type { StoreConsumers } from "./reads.ts";
import {
  blocks,
  conventionStore,
  envConstraint,
  envValueProblem,
  type KeyStatus,
} from "../../../../kitshn/src/v3/env-rules.ts";

/**
 * What the resolver reads of the values of cards (a "store" is any card that holds values). It reads nothing of a card
 * that the caller may not see (`visible`), so a check never tells whether such a card exists or its keys. `value` opens
 * a secret, so it runs only where the caller may read that key.
 */
export interface StoreView {
  /** The caller views the card or reads one of its keys. A card that does not exist is visible only to who sees all. */
  visible(storeId: string): boolean;
  /** No card has this id. Only the convention store of an app card asks it (see `resolveKey`). */
  missing(storeId: string): boolean;
  /** A visible card with this id exists. */
  exists(storeId: string): boolean;
  /** Whether a key of a visible card is a secret or a plain value; null when it has no such key. */
  keyKind(storeId: string, key: string): "secret" | "value" | null;
  has(storeId: string, key: string): boolean;
  /** Whether previews get the key from the card itself (`allowInPreviews` of `values_meta`). */
  allowsPreview(storeId: string, key: string): boolean;
  hasPreviewValue(storeId: string, key: string): boolean;
  /** The caller may read the key (`secrets.read.<KEY>` or `values.read.<KEY>`), so kitshn may open it for the checks. */
  readable(storeId: string, key: string): boolean;
  value(storeId: string, key: string, preview: boolean): Promise<string | null>;
}

export interface Resolved {
  readonly source: KeySource | null;
  readonly candidates: readonly string[];
  /** Why the key has no usable source although a binding names one. */
  readonly trouble: {
    readonly status: "ambiguous" | "wrong-kind" | "missing" | "hidden";
    /** Null for `hidden`: the caller learns nothing of a store that it may not see. */
    readonly message: string | null;
  } | null;
}

/** The store and key that give `key`, before any value check. `swap` replaces stores in previews (`previews.stores`). */
export function resolveKey(
  cardId: CardId,
  key: string,
  spec: Exclude<EnvSpec, { kind: "literal" }>,
  bindings: EnvBindings,
  stores: StoreView,
  swap: Readonly<Record<string, string | null>> | null,
): Resolved {
  const kind = spec.kind;
  const swapped = (storeId: string) =>
    swap !== null && Object.hasOwn(swap, storeId) ? swap[storeId]! : storeId;
  const hidden: Resolved = { source: null, candidates: [], trouble: { status: "hidden", message: null } };
  const named = (storeId: string, storeKey: string, via: KeySource["via"]): Resolved => {
    const target = swapped(storeId);
    if (target === null) return { source: null, candidates: [], trouble: null };
    if (!stores.visible(target)) return hidden;
    if (!stores.exists(target))
      return {
        source: null,
        candidates: [],
        trouble: { status: "missing", message: `the store ${target} does not exist` },
      };
    const found = stores.keyKind(target, storeKey);
    if (found !== null && found !== kind)
      return {
        source: null,
        candidates: [],
        trouble: {
          status: "wrong-kind",
          message: `${storeKey} of ${target} is a ${found}, and ${key} needs a ${kind}`,
        },
      };
    return { source: { storeId: target, storeKey, via }, candidates: [target], trouble: null };
  };
  if (spec.from !== undefined) return named(spec.from, spec.key ?? key, "from");
  const alias = bindings.aliases?.[key];
  if (alias !== undefined) return named(alias.storeId, alias.key, "alias");

  // Two stores that previews swap to one store are one candidate.
  const bound = [...new Set((bindings.stores ?? []).map(swapped))].filter((storeId) => storeId !== null);
  const rawConvention = bindings.noConvention === true ? null : conventionStore(cardId, spec.kind);
  const conventionSwapped = rawConvention !== null && swap !== null && Object.hasOwn(swap, rawConvention);
  const convention = rawConvention === null ? null : swapped(rawConvention);
  // Known limit: an unswapped convention store that does not exist counts as absent for every caller, so a viewer of
  // the app card learns whether `<cardId>-secrets` exists. A preview swap target is treated like a named store so
  // `previewStores` cannot probe whether an arbitrary card id exists.
  const conventionSeen =
    convention === null || stores.visible(convention) || (!conventionSwapped && stores.missing(convention));
  const gives = (storeId: string | null): storeId is string =>
    storeId !== null && stores.visible(storeId) && stores.keyKind(storeId, key) === kind;
  const wired = bound.filter(gives);
  const fallback = gives(convention) ? convention : null;
  const candidates = [...new Set([...wired, ...(fallback === null ? [] : [fallback])])];
  const pin = bindings.pins?.[key];
  if (pin !== undefined && candidates.includes(swapped(pin) ?? "")) {
    return { source: { storeId: swapped(pin)!, storeKey: key, via: "pin" }, candidates, trouble: null };
  }
  // A store that the caller may not see could give the key too, so kitshn cannot tell where it comes from.
  const unseenBound = bound.filter((storeId) => !stores.visible(storeId));
  if (unseenBound.length > 0 || !conventionSeen) {
    return {
      source: null,
      candidates,
      trouble: {
        status: "hidden",
        message: unseenBound.length > 0 ? "a wired store is hidden from this caller" : null,
      },
    };
  }
  if (wired.length > 1)
    return {
      source: null,
      candidates,
      trouble: { status: "ambiguous", message: `the stores ${wired.join(" and ")} both give it; pin one` },
    };
  if (wired.length === 1)
    return { source: { storeId: wired[0]!, storeKey: key, via: "wired" }, candidates, trouble: null };
  if (fallback !== null)
    return { source: { storeId: fallback, storeKey: key, via: "convention" }, candidates, trouble: null };
  return { source: null, candidates, trouble: null };
}

interface ModeResult {
  readonly status: KeyStatus;
  readonly message: string | null;
  /** The value for the app; null when it gets none. Only `stores.env` reads it. */
  readonly value: string | null;
}

async function checkMode(
  spec: Exclude<EnvSpec, { kind: "literal" }>,
  resolved: Resolved,
  stores: StoreView,
  preview: boolean,
  candidate: { readonly storeId: string; readonly key: string; readonly value: string | null } | null,
): Promise<ModeResult> {
  const optionalOr = (status: KeyStatus, message: string): ModeResult =>
    spec.optional === true
      ? { status: "optional", message: null, value: null }
      : { status, message, value: null };
  if (recipeDecides(spec, preview))
    return spec.kind === "value" && typeof spec.preview === "object"
      ? { status: "valid", message: null, value: spec.preview.value }
      : { status: "preview-off", message: "the recipe keeps it out of previews", value: null };
  if (resolved.trouble !== null)
    return { status: resolved.trouble.status, message: resolved.trouble.message, value: null };
  const source = resolved.source;
  if (source === null) {
    if (spec.kind === "value" && spec.default !== undefined)
      return { status: "default", message: null, value: spec.default };
    return optionalOr("missing", "no store gives it");
  }
  const isCandidate =
    candidate !== null && candidate.storeId === source.storeId && candidate.key === source.storeKey;
  // A key that the caller may not read is hidden whether or not the card has it, so a check probes no key name.
  if (!isCandidate && !stores.readable(source.storeId, source.storeKey))
    return { status: "hidden", message: null, value: null };
  // Only a `from` or an alias names a store that may lack the key: as with no store, the default stands in.
  if (isCandidate ? candidate.value === null : !stores.has(source.storeId, source.storeKey)) {
    if (spec.kind === "value" && spec.default !== undefined)
      return { status: "default", message: null, value: spec.default };
    return optionalOr(
      "missing",
      isCandidate
        ? `${source.storeId} would no longer give it`
        : `${source.storeId} has no key ${source.storeKey}`,
    );
  }
  let usePreviewValue = false;
  if (preview) {
    const override = stores.hasPreviewValue(source.storeId, source.storeKey);
    if (spec.kind === "secret" && spec.preview === "override") {
      if (!override)
        return {
          status: "preview-off",
          message: `needs preview:${source.storeKey} in ${source.storeId}`,
          value: null,
        };
      usePreviewValue = true;
    } else if (!stores.allowsPreview(source.storeId, source.storeKey)) {
      if (!override)
        return {
          status: "preview-off",
          message: `${source.storeId} keeps it out of previews and has no preview value`,
          value: null,
        };
      usePreviewValue = true;
    }
  }
  if (!stores.readable(source.storeId, source.storeKey))
    return { status: "hidden", message: null, value: null };
  const value =
    isCandidate && !usePreviewValue
      ? candidate.value
      : await stores.value(source.storeId, source.storeKey, usePreviewValue);
  if (value === null) return optionalOr("missing", `${source.storeId} has no key ${source.storeKey}`);
  const problem = envValueProblem(spec, value);
  return problem === null
    ? { status: "valid", message: null, value }
    : { status: "invalid", message: problem, value: null };
}

/** A preview takes the key from the recipe itself (`preview: "block"` or a preview value), whatever the stores hold. */
const recipeDecides = (spec: Exclude<EnvSpec, { kind: "literal" }>, preview: boolean) =>
  preview && (spec.preview === "block" || (spec.kind === "value" && typeof spec.preview === "object"));

/** A preview loses a key it needs: the store or the recipe keeps it out, and the app does not run without it. */
const breaksPreview = (spec: EnvSpec, status: KeyStatus) =>
  blocks(status) ||
  (status === "preview-off" && spec.kind !== "literal" && spec.preview !== "block" && spec.optional !== true);

/** Maximum number of card IDs in one passive map read. */
export const MAX_ENV_CHECK_CARDS = 500;

export interface EnvCheckInput {
  readonly cardId: CardId;
  readonly appKey: string | null;
  readonly env: EnvSchema;
  readonly bindings: EnvBindings;
  readonly previewSwap: Readonly<Record<string, string | null>>;
  readonly candidate: {
    readonly storeId: string;
    readonly key: string;
    readonly value: string | null;
  } | null;
}

/** Sources the resolver can consult before and after a preview swap. */
export function envStoreIds({
  cardId,
  env,
  bindings,
  previewSwap,
}: Pick<EnvCheckInput, "cardId" | "env" | "bindings" | "previewSwap">) {
  const ids = new Set<string>();
  const add = (id: string) => {
    ids.add(id);
    if (Object.hasOwn(previewSwap, id) && previewSwap[id] != null) ids.add(previewSwap[id]);
  };
  for (const [key, spec] of Object.entries(env)) {
    if (spec.kind === "literal") continue;
    const named = spec.from ?? bindings.aliases?.[key]?.storeId;
    if (named !== undefined) add(named);
    else {
      for (const id of bindings.stores ?? []) add(id);
      if (!bindings.noConvention) add(conventionStore(cardId, spec.kind));
    }
  }
  return ids;
}

/** Every key of an app in both modes, as `stores.check` answers it. */
export async function checkAppEnv(input: EnvCheckInput, stores: StoreView): Promise<AppEnvCheck> {
  const keys: KeyCheck[] = [];
  const blocksDeploy: string[] = [];
  const breaksPreviews: string[] = [];
  for (const [key, spec] of Object.entries(input.env)) {
    if (spec.kind === "literal") {
      keys.push({
        key,
        kind: "literal",
        constraint: envConstraint(spec),
        status: "constant",
        previewStatus: "constant",
        message: null,
        previewMessage: null,
        source: null,
        candidates: [],
      });
      continue;
    }
    const prod = resolveKey(input.cardId, key, spec, input.bindings, stores, null);
    const previewResolved = resolveKey(input.cardId, key, spec, input.bindings, stores, input.previewSwap);
    const now = await checkMode(spec, prod, stores, false, input.candidate);
    const later = await checkMode(spec, previewResolved, stores, true, input.candidate);
    keys.push({
      key,
      kind: spec.kind,
      constraint: envConstraint(spec),
      status: now.status,
      previewStatus: later.status,
      message: now.message,
      previewMessage: later.message,
      source: prod.source,
      candidates: [...prod.candidates],
    });
    // A resolver `hidden` (source === null) means an unseen store stopped resolution, which `stores.env` also refuses.
    if (blocks(now.status) || (now.status === "hidden" && prod.source === null)) blocksDeploy.push(key);
    if (breaksPreview(spec, later.status) || (later.status === "hidden" && previewResolved.source === null))
      breaksPreviews.push(key);
  }
  return {
    cardId: input.cardId,
    appKey: input.appKey,
    bindings: input.bindings,
    keys,
    blocksDeploy,
    breaksPreviews,
  };
}

/**
 * The values that a deploy gives an app (`stores.env`): every key that a store gives, checked; `missing` for the CLI's
 * `KITSHN_<KEY>` fallback and the defaults; `problems` for every key that stops the deploy. `denied`: the caller may
 * not see or use the store of the key, as opposed to a value or a binding that is wrong.
 */
export async function envValues(
  input: Omit<EnvCheckInput, "candidate" | "appKey">,
  stores: StoreView,
  preview: boolean,
): Promise<{
  readonly values: Record<string, string>;
  readonly missing: string[];
  readonly problems: { readonly key: string; readonly message: string; readonly denied: boolean }[];
}> {
  const values: Record<string, string> = {};
  const missing: string[] = [];
  const problems: { key: string; message: string; denied: boolean }[] = [];
  for (const [key, spec] of Object.entries(input.env)) {
    if (spec.kind === "literal") {
      values[key] = spec.value;
      continue;
    }
    const resolved = resolveKey(
      input.cardId,
      key,
      spec,
      input.bindings,
      stores,
      preview ? input.previewSwap : null,
    );
    // A binding that names a store which is missing, hidden, of the other kind or ambiguous stops the deploy, as it does
    // in `stores.check`, instead of falling back to the params.
    if (!recipeDecides(spec, preview) && resolved.trouble !== null) {
      problems.push({
        key,
        message: resolved.trouble.message ?? "comes from a store that this deploy may not see",
        denied: resolved.trouble.status === "hidden",
      });
      continue;
    }
    if (resolved.source !== null && !stores.readable(resolved.source.storeId, resolved.source.storeKey)) {
      problems.push({
        key,
        message: `comes from ${resolved.source.storeKey} of ${resolved.source.storeId}, which this deploy may not read`,
        denied: true,
      });
      continue;
    }
    const result = await checkMode(spec, resolved, stores, preview, null);
    if (result.value !== null && result.status !== "default") values[key] = result.value;
    else if (result.status === "missing" || result.status === "default" || result.status === "optional")
      missing.push(key);
    else if (result.status === "preview-off") {
      if (breaksPreview(spec, result.status))
        problems.push({ key, message: result.message ?? "is not for previews", denied: false });
    } else if (blocks(result.status))
      problems.push({ key, message: result.message ?? result.status, denied: false });
  }
  return { values, missing, problems };
}

/** One app card that `storeConsumers` checks: its stored env and the bindings of the map. */
export interface ConsumerApp {
  readonly cardId: CardId;
  readonly appKey: string;
  readonly env: EnvSchema;
  readonly bindings: EnvBindings;
  readonly previewSwap: Readonly<Record<string, string | null>>;
}

/**
 * What `stores.consumers` answers for one card: each key that an app takes from it (or that it gives together with
 * another wired store, with no pin), and each key that an app wants from it. With `candidate`, as if the key held that
 * value (null: as if it were deleted).
 */
export async function storeConsumers(
  storeId: string,
  apps: readonly ConsumerApp[],
  stores: StoreView,
  candidate: { readonly key: string; readonly value: string | null } | null,
): Promise<StoreConsumers> {
  const consumers: StoreConsumers["consumers"][number][] = [];
  const wanted: StoreConsumers["wanted"][number][] = [];
  for (const app of apps) {
    const checked = await checkAppEnv(
      {
        cardId: app.cardId,
        appKey: app.appKey,
        env: app.env,
        bindings: app.bindings,
        previewSwap: app.previewSwap,
        candidate: candidate === null ? null : { storeId, ...candidate },
      },
      stores,
    );
    for (const each of checked.keys) {
      const spec = app.env[each.key];
      if (spec === undefined || spec.kind === "literal") continue;
      const row = {
        cardId: app.cardId,
        appKey: app.appKey,
        envKey: each.key,
        kind: spec.kind,
        constraint: each.constraint,
        status: each.status,
        previewStatus: each.previewStatus,
        message: each.message,
      };
      // A candidate that a resolver no longer finds still names this store as the source it had.
      const source = each.source ?? resolveKey(app.cardId, each.key, spec, app.bindings, stores, null).source;
      if (source?.storeId === storeId) consumers.push({ ...row, storeKey: source.storeKey, via: source.via });
      // A key that this store and another wired store both give, with no pin: the map offers a pin here.
      else if (each.status === "ambiguous" && each.candidates.includes(storeId))
        consumers.push({ ...row, storeKey: each.key, via: "wired" });
      else if (
        each.status === "missing" &&
        ((app.bindings.stores ?? []).includes(storeId) ||
          (app.bindings.noConvention !== true && conventionStore(app.cardId, spec.kind) === storeId))
      )
        wanted.push({
          cardId: app.cardId,
          appKey: app.appKey,
          envKey: each.key,
          kind: spec.kind,
          constraint: envConstraint(spec),
        });
    }
  }
  return { consumers, wanted };
}

/**
 * The `needs` of stored recipes as card pairs (app card → the cards of the apps that it needs), for the Links lens of
 * the map. Only pairs where `visible` holds both cards, so a viewer never learns of a hidden card. Keys are user data
 * (a card may be called `constructor`), so lookups go through `Object.hasOwn` and the pairs build in a `Map`.
 */
export function recipeNeedsOf(
  currents: Iterable<{
    readonly apps: Readonly<Record<string, unknown>>;
    readonly cards: Readonly<Record<string, string>>;
  }>,
  visible: (cardId: string) => boolean,
): Record<string, string[]> {
  const pairs = new Map<string, Set<string>>();
  for (const current of currents) {
    const cardOf = (key: string) => (Object.hasOwn(current.cards, key) ? current.cards[key] : undefined);
    for (const [key, app] of Object.entries(current.apps)) {
      const from = cardOf(key);
      if (from === undefined || !visible(from)) continue;
      const needs = (app as { needs?: { apps?: unknown } } | null)?.needs?.apps;
      if (!Array.isArray(needs)) continue;
      for (const dep of needs) {
        const card = typeof dep === "string" ? cardOf(dep) : undefined;
        if (card === undefined || card === from || !visible(card)) continue;
        const to = pairs.get(from) ?? new Set<string>();
        pairs.set(from, to.add(card));
      }
    }
  }
  return Object.fromEntries([...pairs].map(([from, to]) => [from, [...to]]));
}

// The map UI reads the env ops through these, so it never imports a module that holds `effect`.
export type { StoreConsumers } from "./reads.ts";
export type {
  AppEnvCheck,
  KeyCheck,
  KeySource,
  RecipeSnapshot,
  StoredRecipe,
} from "../../../../kitshn/src/v3/context.ts";
export type {
  EnvBindings,
  EnvSchema,
  EnvSpec,
  SecretSpec,
  ValueSpec,
} from "../../../../kitshn/src/v3/env.ts";
export {
  ENV_KEY,
  KEY_STATUSES,
  blocks,
  conventionStore,
  envConstraint,
  envValueProblem,
  type KeyStatus,
} from "../../../../kitshn/src/v3/env-rules.ts";
