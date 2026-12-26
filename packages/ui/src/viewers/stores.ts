// The `secrets` and `values` ops of the values of a card (packages/edge/src/v3/plugins/stores.ts), and the decoder of
// their output. `secrets.list` names the keys and answers the plain values only; `secrets.read` reveals one secret. The
// env ops (`stores.check`, `stores.set_bindings`, `stores.consumers`) never answer a secret value.
import {
  capabilityConfig,
  hasCapability,
  keyMetas,
  runtimeConfig,
  type Card,
  type CardId,
  type Graph,
  type JsonObject,
  type KeyMeta,
  type MemberId,
  isRecord,
} from "@kitshn/core/client";
import type { StoreConsumers } from "@kitshn/edge/reads";
import {
  MAX_ENV_CHECK_CARDS,
  type AppEnvCheck,
  type EnvBindings,
  type EnvSchema,
} from "@kitshn/edge/store-env";
import { readJson } from "../lib/kernel.ts";
import { BACKGROUND, callPluginOp, pluginData, type ReadCall } from "../lib/plugin-op.ts";
import { canRunPassive } from "../lib/passive.ts";

/**
 * What a card holds, for the Env panel: `values` when every key is a plain value, else `secrets`. The editor shows each
 * key as what it is (`StoreKey.secret`). Known limit: the Env panel still picks one icon and one kind per card; revisit
 * when it lists the keys of a card by kind.
 */
export const SECRET_STORE = "secrets";
export const VALUE_STORE = "values";
/** A vault: a card with `values_meta`, which the Env panel offers as a store. Every card holds secrets and values. */
export const isVault = (card: Card) => hasCapability(card, "values_meta");

/**
 * Whether a passive `stores.check` runs with no approval or passkey prompt. Passive callers (map badges, tab badge)
 * must not create pending Asks when the viewer reaches the card only through an `asks` Wire (or needs a passkey).
 */
export const canCheckEnv = (graph: Graph, viewer: MemberId, cardId: CardId, now: number): boolean =>
  canRunPassive(graph, viewer, cardId, "stores.check", now);

/** A store key is an environment variable name, because `secrets.inject` hands keys to workloads as variables. */
export const STORE_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** A key that a deploy misses, as its link names it. */
export interface MissingKey {
  readonly key: string;
  readonly secret: boolean;
}

export interface StoreKey {
  readonly key: string;
  /** A sealed secret; else a plain value. */
  readonly secret: boolean;
  readonly allowInPreviews: boolean;
  /** The key has a preview override value. */
  readonly previewOverride: boolean;
}

/** The keys of a card. `values` and `previewValues` hold the plain values that the viewer may read, and no secret. */
export interface StoreList {
  readonly kind: typeof SECRET_STORE | typeof VALUE_STORE;
  readonly keys: readonly StoreKey[];
  readonly values: Readonly<Record<string, string>>;
  readonly previewValues: Readonly<Record<string, string>>;
}

/** A value to check before it is saved. `value: null` checks the delete of the key. */
export interface EnvCandidate {
  readonly storeId: string;
  readonly key: string;
  readonly value: string | null;
}

/** The input of `stores.check`: `bindings` tries other bindings, `candidate` an unsaved value. */
export interface EnvCheckInput {
  readonly cardId: CardId;
  readonly env?: EnvSchema;
  readonly bindings?: EnvBindings;
  readonly candidate?: EnvCandidate;
}

export interface StoresSource {
  readonly list: (cardId: CardId, call?: ReadCall) => Promise<StoreList>;
  readonly read: (cardId: CardId, key: string) => Promise<string>;
  /** `preview: true` sets the preview override value of an existing key; `secret` seals it. */
  readonly set: (
    cardId: CardId,
    key: string,
    value: string,
    preview: boolean,
    secret: boolean,
  ) => Promise<void>;
  /** `preview: true` deletes only the preview override value. */
  readonly delete: (cardId: CardId, key: string, preview: boolean, secret: boolean) => Promise<void>;
  /** `stores.check`: every env key of an app card in production and in previews. */
  readonly check: (input: EnvCheckInput, signal?: AbortSignal, call?: ReadCall) => Promise<AppEnvCheck>;
  readonly checkMany: (cardIds: readonly CardId[], signal?: AbortSignal) => Promise<readonly AppEnvCheck[]>;
  /** `stores.set_bindings`: the stores wired to an app card, its pins, aliases and convention opt-out. */
  readonly setBindings: (cardId: CardId, bindings: EnvBindings) => Promise<void>;
  /** `actions.configure`: the Actions of a card, such as the hidden test Action of a key; null removes them all. */
  readonly configureActions: (cardId: CardId, actions: JsonObject | null, mode?: "append") => Promise<void>;
  /** `stores.consumers`: the apps that read keys of a store, checked as if `candidate` were saved. */
  readonly consumers: (
    storeId: CardId,
    candidate?: { readonly key: string; readonly value: string | null },
    call?: ReadCall,
  ) => Promise<StoreConsumers>;
}

/** Checks the outer shape only. The Worker owns the output schema (`AppEnvCheck` of the recipe context). */
export function decodeEnvCheck(value: unknown): AppEnvCheck {
  if (
    !isRecord(value) ||
    !Array.isArray(value.keys) ||
    !Array.isArray(value.blocksDeploy) ||
    !Array.isArray(value.breaksPreviews) ||
    !isRecord(value.bindings)
  )
    throw new Error("stores.check sent an answer that the map cannot read.");
  return value as unknown as AppEnvCheck;
}

/** Checks the outer shape only. The Worker owns the output schema (`StoreConsumers` of shared/reads.ts). */
export function decodeConsumers(value: unknown): StoreConsumers {
  if (
    !isRecord(value) ||
    !Array.isArray(value.consumers) ||
    !Array.isArray(value.wanted) ||
    !Array.isArray(value.all)
  )
    throw new Error("stores.consumers sent an answer that the map cannot read.");
  return value as unknown as StoreConsumers;
}

const isStoreKey = (
  value: unknown,
): value is StoreKey & { readonly value?: string; readonly previewValue?: string } =>
  isRecord(value) &&
  typeof value.key === "string" &&
  typeof value.secret === "boolean" &&
  typeof value.allowInPreviews === "boolean" &&
  typeof value.previewOverride === "boolean" &&
  (value.value === undefined || typeof value.value === "string") &&
  (value.previewValue === undefined || typeof value.previewValue === "string");

/** Checks the output of `secrets.list`, whose plain keys carry their values. */
export function decodeStoreList(value: unknown): StoreList {
  if (!isRecord(value) || !Array.isArray(value.keys) || !value.keys.every(isStoreKey))
    throw new Error("secrets.list: the answer has no list of keys");
  const keys = value.keys.map(({ key, secret, allowInPreviews, previewOverride }) => ({
    key,
    secret,
    allowInPreviews,
    previewOverride,
  }));
  const values: Record<string, string> = {};
  const previewValues: Record<string, string> = {};
  for (const each of value.keys) {
    if (each.secret) continue;
    // Whoever learned only the names gets no plain value either.
    if (each.value !== undefined) values[each.key] = each.value;
    if (each.previewValue !== undefined) previewValues[each.key] = each.previewValue;
  }
  const kind = value.keys.length === 0 || value.keys.some((each) => each.secret) ? SECRET_STORE : VALUE_STORE;
  return { kind, keys, values, previewValues };
}

async function checkBatch(cardIds: readonly CardId[], signal?: AbortSignal) {
  const data = await readJson("/api/stores/checks", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cardIds }),
    signal: signal ?? null,
  });
  if (!Array.isArray(data)) throw new Error("Invalid map env checks.");
  return data.map(decodeEnvCheck);
}

export const httpStores: StoresSource = {
  list: async (cardId, call = BACKGROUND) =>
    decodeStoreList(pluginData(await callPluginOp("secrets.list", { cardId }, null, call))),
  async read(cardId, key) {
    // One key of either kind: `secrets.inject` reads it under the read op of that key.
    const data = pluginData(await callPluginOp("secrets.inject", { cardId, keys: [key] }));
    const value = isRecord(data) && isRecord(data.values) ? data.values[key] : undefined;
    if (typeof value !== "string") throw new Error("secrets.inject: the answer has no value");
    return value;
  },
  async set(cardId, key, value, preview, secret) {
    pluginData(await callPluginOp(secret ? "secrets.set" : "values.set", { cardId, key, value, preview }));
  },
  async delete(cardId, key, preview, secret) {
    pluginData(await callPluginOp(secret ? "secrets.delete" : "values.delete", { cardId, key, preview }));
  },
  // The map checks on load and hover: that never prompts, not even for the plain login.
  check: async (input, signal, call = { ...BACKGROUND, silent: true }) =>
    decodeEnvCheck(
      pluginData(await callPluginOp("stores.check", input, null, { ...call, ...(signal ? { signal } : {}) })),
    ),
  async checkMany(cardIds, signal) {
    const requests = [];
    for (let i = 0; i < cardIds.length; i += MAX_ENV_CHECK_CARDS)
      requests.push(checkBatch(cardIds.slice(i, i + MAX_ENV_CHECK_CARDS), signal));
    const results = await Promise.allSettled(requests);
    if (results.length && results.every((result) => result.status === "rejected")) throw results[0]!.reason;
    return results.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
  },
  async setBindings(cardId, bindings) {
    pluginData(await callPluginOp("stores.set_bindings", { cardId, bindings }));
  },
  async configureActions(cardId, actions, mode) {
    pluginData(
      await callPluginOp(
        "actions.configure",
        mode === "append" ? { cardId, append: actions } : { cardId, actions },
      ),
    );
  },
  consumers: async (cardId, candidate, call = BACKGROUND) =>
    decodeConsumers(
      pluginData(
        await callPluginOp(
          "stores.consumers",
          candidate === undefined ? { cardId } : { cardId, candidate },
          null,
          call,
        ),
      ),
    ),
};

/** The `envBindings` of the runtime config of an app card, as `stores.set_bindings` writes it. */
export function bindingsOf(card: Card): EnvBindings {
  const body = runtimeConfig(card) ?? {};
  return isRecord(body.envBindings) ? (body.envBindings as EnvBindings) : {};
}

/** The `values_meta` of a card: its preview policy and the metadata of each key, as `card.set_capability` writes it. */
export interface StoreData {
  readonly allowInPreviews: boolean;
  readonly keys: Readonly<Record<string, KeyMeta>>;
  /** The whole config, so a write keeps the fields that the panel does not edit (`offlineCacheTtl`). */
  readonly config: JsonObject;
}

/** Reads the `values_meta` of a card. A missing `allowInPreviews` means true, as the plugin reads it. */
export function storeData(card: Card): StoreData {
  const body = capabilityConfig(card, "values_meta") ?? {};
  return {
    allowInPreviews: typeof body.allowInPreviews === "boolean" ? body.allowInPreviews : true,
    keys: keyMetas(body),
    config: body,
  };
}

/** The `values_meta` config with the metadata of one key replaced; `{}` keeps the key with no metadata. */
export const withKeyMeta = (data: StoreData, key: string, meta: KeyMeta): JsonObject =>
  ({ ...data.config, keys: { ...data.keys, [key]: meta } }) as unknown as JsonObject;

/** Whether previews get `key`: its own setting, else the store's. */
export const allowsPreview = (data: StoreData, key: string) =>
  data.keys[key]?.allowInPreviews ?? data.allowInPreviews;
