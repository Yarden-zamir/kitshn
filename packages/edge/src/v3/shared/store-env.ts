// Where each typed env key of an app finds its value (docs/internals/deploys.md K-808), for `stores.check`,
// `stores.env` and `stores.consumers`: an explicit `from`, a map alias, a pin, the store cards wired to the app card,
// then the convention stores `<cardId>-secrets` and `<cardId>-values`. A key that none of them gives falls back to the
// `KITSHN_<KEY>` params of the deploy, then to its default, and last to the card of the app itself. The answers name
// stores and keys, never a value. It holds no `effect`, so the map demo runs this same resolver (`@kitshn/edge/store-env`).
import type { CardId } from "@kitshn/core";
import type { AppEnvCheck, KeyCheck, KeySource } from "../../../../kitshn/src/v3/context.ts";
import type { BindingsRemoved, EnvBindings, EnvSchema, EnvSpec } from "../../../../kitshn/src/v3/env.ts";
import type { StoreConsumers } from "./reads.ts";
import {
  blocks,
  conventionStore,
  envConstraint,
  envValueProblem,
  type KeyStatus,
} from "../../../../kitshn/src/v3/env-rules.ts";

/** The bindings that a write leaves: first `remove` goes, then `added` comes in. */
export function changeBindings(
  before: EnvBindings,
  added: EnvBindings = {},
  { stores: gone = [], keys = [] }: BindingsRemoved = {},
): EnvBindings {
  const left = <T>(entries: Readonly<Record<string, T>> = {}) =>
    Object.fromEntries(Object.entries(entries).filter(([key]) => !keys.includes(key)));
  const stores = (before.stores ?? []).filter((id) => !gone.includes(id));
  return {
    ...before,
    ...added,
    stores: [...new Set([...stores, ...(added.stores ?? [])])],
    pins: { ...left(before.pins), ...added.pins },
    aliases: { ...left(before.aliases), ...added.aliases },
  };
}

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
  /** No other place gives the key, and the caller may not read it on the card of the app, so it may be there. */
  readonly unread: boolean;
  /** A param of the deploy gives the key when no store does. */
  readonly param: boolean;
  /** What to know about the card of the app, or about the param, when that card gives nothing. */
  readonly note: string | null;
}

/** What a deploy has already, before it looks at the card of the app. */
export interface Given {
  /** The names of its `KITSHN_<KEY>` params. */
  readonly params: readonly string[];
  /** The keys of the cards of which the app takes every key (`secrets` and `stores` of the recipe). */
  readonly bagged: readonly string[];
}

/** The card of the app itself, where a key is looked for last. */
interface OwnCard {
  readonly cardId: CardId;
  /** Previews look at their own card only, never at the one of the production app. */
  readonly closed: boolean;
  /** What gives the key before this card does. */
  readonly given: "param" | "bag" | null;
}

/** null: nobody says what the deploy has already, so this card may not give a key that a param gives in truth. */
function ownCardFor(
  input: Pick<EnvCheckInput, "cardId" | "previewCard" | "given" | "bags">,
  key: string,
  spec: Exclude<EnvSpec, { kind: "literal" }>,
  preview: boolean,
  stores: StoreView,
): OwnCard | null {
  const { cardId, previewCard, given, bags } = input;
  if (given === null) return null;
  const own = { cardId, closed: preview && !previewCard };
  // Only a preview value in a store gives such a key to a preview.
  if (preview && spec.kind === "secret" && spec.preview === "override") return { ...own, given: null };
  if (given.params.includes(key)) return { ...own, given: "param" };
  // A key that the app needs must have a source of its own (`givenByBag`).
  const bagged = given.bagged.includes(key) || bags.some((bag) => stores.has(bag, key));
  return { ...own, given: spec.optional === true && bagged ? "bag" : null };
}

/**
 * The last place of a key: the card of the app. It never stops a deploy that works without it, so whatever is wrong
 * here only explains why the key is missing.
 */
function onOwnCard(
  key: string,
  spec: Exclude<EnvSpec, { kind: "literal" }>,
  own: OwnCard,
  stores: StoreView,
): Resolved {
  const none = { source: null, candidates: [], trouble: null, unread: false, param: false, note: null };
  const { cardId } = own;
  if (own.given === "param") {
    const unused = !own.closed && stores.readable(cardId, key) && stores.keyKind(cardId, key) === spec.kind;
    const gives = `KITSHN_${key} of the workflow gives it`;
    return {
      ...none,
      param: true,
      candidates: unused ? [cardId] : [],
      note: unused
        ? `${gives}, so ${key} of ${cardId} is not used: remove the parameter to take it from the card`
        : gives,
    };
  }
  if (own.closed) {
    const falls = spec.kind === "value" && spec.default !== undefined;
    const note = `no store gives it, and a preview takes no key from ${cardId}, the card of the production app`;
    return { ...none, note: falls ? null : note };
  }
  if (own.given === "bag") return none;
  const found = stores.keyKind(cardId, key);
  const source = { storeId: cardId, storeKey: key, via: "own" } as const;
  // The default is one of the places before the card, so a recipe with one keeps the value that it has.
  if (spec.kind === "value" && spec.default !== undefined)
    return {
      ...none,
      note:
        found === "value"
          ? `the default of the recipe wins over ${key} of ${cardId}: name the card with from, or drop the default`
          : null,
    };
  if (!stores.readable(cardId, key))
    return {
      ...none,
      source: found === spec.kind ? source : null,
      unread: true,
      note: `no store gives it, and to take it from ${cardId} needs control for ${spec.kind === "secret" ? "secrets" : "values"}.read.${key} there`,
    };
  if (found === spec.kind) return { ...none, source, candidates: [cardId] };
  return found === null
    ? none
    : { ...none, note: `${key} of ${cardId} is a ${found}, and this key needs a ${spec.kind}` };
}

/**
 * The store and key that give `key`, before any value check. `swap` replaces stores in previews (`previews.stores`).
 * `own`: null when the card of the app is no place to look at.
 */
export function resolveKey(
  cardId: CardId,
  key: string,
  spec: Exclude<EnvSpec, { kind: "literal" }>,
  bindings: EnvBindings,
  stores: StoreView,
  swap: Readonly<Record<string, string | null>> | null,
  own: OwnCard | null,
): Resolved {
  const resolved = resolveStore(cardId, key, spec, bindings, stores, swap);
  const named = spec.from !== undefined || bindings.aliases?.[key] !== undefined;
  return own === null || named || resolved.source !== null || resolved.trouble !== null
    ? {
        ...resolved,
        unread: false,
        param: own?.given === "param",
        note: own?.given === "param" ? `KITSHN_${key} of the workflow gives it` : null,
      }
    : onOwnCard(key, spec, own, stores);
}

/** The places that the recipe and the map name, and the convention stores. */
function resolveStore(
  cardId: CardId,
  key: string,
  spec: Exclude<EnvSpec, { kind: "literal" }>,
  bindings: EnvBindings,
  stores: StoreView,
  swap: Readonly<Record<string, string | null>> | null,
): Omit<Resolved, "unread" | "param" | "note"> {
  const kind = spec.kind;
  const swapped = (storeId: string) =>
    swap !== null && Object.hasOwn(swap, storeId) ? swap[storeId]! : storeId;
  const hidden: ReturnType<typeof resolveStore> = {
    source: null,
    candidates: [],
    trouble: { status: "hidden", message: null },
  };
  const named = (storeId: string, storeKey: string, via: KeySource["via"]): typeof hidden => {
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
  if (resolved.unread) return { status: "hidden", message: resolved.note, value: null };
  const source = resolved.source;
  const given: ModeResult | null = resolved.param
    ? { status: "given", message: resolved.note, value: null }
    : null;
  if (source === null) {
    if (given !== null) return given;
    if (spec.kind === "value" && spec.default !== undefined)
      return { status: "default", message: resolved.note, value: spec.default };
    return optionalOr("missing", resolved.note ?? "no store gives it");
  }
  const isCandidate =
    candidate !== null && candidate.storeId === source.storeId && candidate.key === source.storeKey;
  // A key that the caller may not read is hidden whether or not the card has it, so a check probes no key name.
  if (!isCandidate && !stores.readable(source.storeId, source.storeKey))
    return { status: "hidden", message: null, value: null };
  // Only a `from` or an alias names a store that may lack the key: as with no store, the param or default stands in.
  if (isCandidate ? candidate.value === null : !stores.has(source.storeId, source.storeKey)) {
    if (given !== null) return given;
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
  /** The card is one of a pull request preview, so its own keys are for previews. */
  readonly previewCard: boolean;
  /** The recipe makes previews. Without them, no key breaks one. */
  readonly previews: boolean;
  /** null: the caller does not say, such as a CLI from before the card of the app was a place. */
  readonly given: Given | null;
  /** The cards of which the app takes every key (`secrets` and `stores` of the recipe). */
  readonly bags: readonly string[];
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
  bags,
}: Pick<EnvCheckInput, "cardId" | "env" | "bindings" | "previewSwap" | "bags">) {
  const ids = new Set<string>();
  // Every key without a named store may come from the card itself.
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
      ids.add(cardId);
      if (spec.optional === true) for (const id of bags) ids.add(id);
    }
  }
  return ids;
}

/** `stores` as if the card of `candidate` had that key already, also when it is a new one. */
const withCandidate = (
  stores: StoreView,
  candidate: EnvCheckInput["candidate"],
  kind: "secret" | "value",
): StoreView =>
  candidate === null || candidate.value === null
    ? stores
    : {
        ...stores,
        keyKind: (storeId, key) =>
          stores.keyKind(storeId, key) ??
          (storeId === candidate.storeId && key === candidate.key && stores.readable(storeId, key)
            ? kind
            : null),
      };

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
    const view = withCandidate(stores, input.candidate, spec.kind);
    const { cardId, bindings, previewSwap, candidate } = input;
    const own = (preview: boolean) => ownCardFor(input, key, spec, preview, view);
    const prod = resolveKey(cardId, key, spec, bindings, view, null, own(false));
    const previewResolved = resolveKey(cardId, key, spec, bindings, view, previewSwap, own(true));
    const now = await checkMode(spec, prod, view, false, candidate);
    const later = await checkMode(spec, previewResolved, view, true, candidate);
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
    const stopped = (mode: ModeResult, { source, unread }: Resolved) =>
      mode.status === "hidden" && source === null && !unread;
    if (blocks(now.status) || stopped(now, prod)) blocksDeploy.push(key);
    if (input.previews && (breaksPreview(spec, later.status) || stopped(later, previewResolved)))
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

const resolvedFor = (
  input: Omit<EnvCheckInput, "candidate" | "appKey" | "previews">,
  key: string,
  spec: Exclude<EnvSpec, { kind: "literal" }>,
  stores: StoreView,
  preview: boolean,
) =>
  resolveKey(
    input.cardId,
    key,
    spec,
    input.bindings,
    stores,
    preview ? input.previewSwap : null,
    ownCardFor(input, key, spec, preview, stores),
  );

/**
 * The values that a deploy gives an app (`stores.env`): every key that a store gives, checked; `missing` for the CLI's
 * `KITSHN_<KEY>` fallback and the defaults; `problems` for every key that stops the deploy. `denied`: the caller may
 * not see or use the store of the key, as opposed to a value or a binding that is wrong. `reasons`: why a key is
 * missing, or for a key of a param, that the card of the app holds it too and is not used.
 */
export async function envValues(
  input: Omit<EnvCheckInput, "candidate" | "appKey" | "previews">,
  stores: StoreView,
  preview: boolean,
): Promise<{
  readonly values: Record<string, string>;
  readonly missing: string[];
  readonly reasons: Record<string, string>;
  readonly problems: { readonly key: string; readonly message: string; readonly denied: boolean }[];
}> {
  const values: Record<string, string> = {};
  const missing: string[] = [];
  const reasons: Record<string, string> = {};
  const problems: { key: string; message: string; denied: boolean }[] = [];
  for (const [key, spec] of Object.entries(input.env)) {
    if (spec.kind === "literal") {
      values[key] = spec.value;
      continue;
    }
    const resolved = resolvedFor(input, key, spec, stores, preview);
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
    // The card of the app is the last place, so a deploy that may not read it misses the key, as without the card.
    if (resolved.unread && !recipeDecides(spec, preview)) {
      missing.push(key);
      if (resolved.note !== null) reasons[key] = resolved.note;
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
    else if (["missing", "default", "optional", "given"].includes(result.status)) {
      missing.push(key);
      const unused = resolved.param && resolved.source === null && resolved.candidates.includes(input.cardId);
      // A `from` or an alias names a store that lacks the key, which no other text of the CLI can tell.
      const lacks = result.status === "missing" && resolved.source !== null ? result.message : null;
      const reason = resolved.param && !unused ? null : (resolved.note ?? lacks);
      if (reason !== null) reasons[key] = reason;
    } else if (result.status === "preview-off") {
      if (breaksPreview(spec, result.status))
        problems.push({ key, message: result.message ?? "is not for previews", denied: false });
    } else if (blocks(result.status))
      problems.push({ key, message: result.message ?? result.status, denied: false });
  }
  return { values, missing, reasons, problems };
}

/** Where `envValues` takes each key from, without a value: the card, the name there, its kind, and what stands in the way. */
export const envSources = (
  input: Omit<EnvCheckInput, "candidate" | "appKey" | "previews">,
  stores: StoreView,
  preview: boolean,
) =>
  Object.entries(input.env).map(([key, spec]) => {
    if (spec.kind === "literal") return [key];
    const { source, trouble, unread, param } = resolvedFor(input, key, spec, stores, preview);
    return [
      key,
      source && [
        source.storeId,
        source.storeKey,
        stores.readable(source.storeId, source.storeKey),
        stores.keyKind(source.storeId, source.storeKey),
      ],
      trouble?.status ?? null,
      unread,
      param,
    ];
  });

/** One app card that `storeConsumers` checks: its stored env and the bindings of the map. */
export interface ConsumerApp extends Omit<EnvCheckInput, "candidate"> {
  readonly appKey: string;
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
  const all: StoreConsumers["all"][number][] = [];
  for (const app of apps) {
    const { cardId, appKey, bags } = app;
    if (bags.includes(storeId)) all.push({ cardId, appKey });
    const checked = await checkAppEnv(
      { ...app, candidate: candidate === null ? null : { storeId, ...candidate } },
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
      const { source } = each;
      // The card holds the key too, and a param of the workflow wins: the app is no reader of it.
      if (each.status === "given" && source === null && each.candidates.includes(storeId))
        consumers.push({ ...row, storeKey: each.key, via: "own" });
      else if (source?.storeId === storeId)
        consumers.push({ ...row, storeKey: source.storeKey, via: source.via });
      // A key that this store and another wired store both give, with no pin: the map offers a pin here.
      else if (each.status === "ambiguous" && each.candidates.includes(storeId))
        consumers.push({ ...row, storeKey: each.key, via: "wired" });
      else if (
        each.status === "missing" &&
        (cardId === storeId ||
          (app.bindings.stores ?? []).includes(storeId) ||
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
  return { consumers, wanted, all };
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
  BindingsRemoved,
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
