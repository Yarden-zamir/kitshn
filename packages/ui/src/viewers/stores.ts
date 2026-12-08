// The `stores` plugin ops of `secret-store` and `value-store` cards (packages/edge/src/v3/plugins/stores.ts), and the
// decoder of their output. A secret store lists key names only; `stores.read` reveals one value. The env ops
// (`stores.check`, `stores.set_bindings`, `stores.consumers`) never answer a secret value.
import { type Card, type CardId, type Graph, type MemberId } from "@kitshn/core/client";
import type { StoreConsumers } from "@kitshn/edge/reads";
import type { AppEnvCheck, EnvBindings, EnvSchema } from "@kitshn/edge/store-env";
import { isRecord } from "../lib/kernel.ts";
import { callPluginOp, pluginData } from "../lib/op.ts";
import { callPluginOpWithPasskey } from "../lib/op-passkey.ts";
import { canRunPassive } from "../lib/passive.ts";

export const SECRET_STORE = "secret-store";
export const VALUE_STORE = "value-store";
export const isStoreCard = (card: Card) => card.kind === SECRET_STORE || card.kind === VALUE_STORE;

/**
 * Whether a passive `stores.check` runs with no approval or passkey prompt. Passive callers (map badges, tab badge)
 * must not create pending Asks when the viewer reaches the card only through an `asks` Wire (or needs a passkey).
 */
export const canCheckEnv = (graph: Graph, viewer: MemberId, cardId: CardId, now: number): boolean =>
  canRunPassive(graph, viewer, cardId, "stores.check", now);

/** A store key is an environment variable name, because `stores.inject` hands keys to workloads as variables. */
export const STORE_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export interface StoreKey {
  readonly key: string;
  readonly allowInPreviews: boolean;
  /** The key has a preview override value. */
  readonly previewOverride: boolean;
}

export type StoreList =
  | { readonly kind: typeof SECRET_STORE; readonly keys: readonly StoreKey[] }
  | {
      readonly kind: typeof VALUE_STORE;
      readonly keys: readonly StoreKey[];
      readonly values: Readonly<Record<string, string>>;
      readonly previewValues: Readonly<Record<string, string>>;
    };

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
  readonly list: (cardId: CardId) => Promise<StoreList>;
  readonly read: (cardId: CardId, key: string) => Promise<string>;
  /** `preview: true` sets the preview override value of an existing key. */
  readonly set: (cardId: CardId, key: string, value: string, preview: boolean) => Promise<void>;
  /** `preview: true` deletes only the preview override value. */
  readonly delete: (cardId: CardId, key: string, preview: boolean) => Promise<void>;
  /** `stores.check`: every env key of an app card in production and in previews. */
  readonly check: (input: EnvCheckInput) => Promise<AppEnvCheck>;
  /** `stores.set_bindings`: the stores wired to an app card, its pins, aliases and convention opt-out. */
  readonly setBindings: (cardId: CardId, bindings: EnvBindings) => Promise<void>;
  /** `stores.consumers`: the apps that read keys of a store, checked as if `candidate` were saved. */
  readonly consumers: (
    storeId: CardId,
    candidate?: { readonly key: string; readonly value: string | null },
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
  if (!isRecord(value) || !Array.isArray(value.consumers) || !Array.isArray(value.wanted))
    throw new Error("stores.consumers sent an answer that the map cannot read.");
  return value as unknown as StoreConsumers;
}

const isStoreKey = (value: unknown): value is StoreKey =>
  isRecord(value) &&
  typeof value.key === "string" &&
  typeof value.allowInPreviews === "boolean" &&
  typeof value.previewOverride === "boolean";

const isTextRecord = (value: unknown): value is Record<string, string> =>
  isRecord(value) && Object.values(value).every((each) => typeof each === "string");

/** Checks the output of `stores.list`. */
export function decodeStoreList(value: unknown): StoreList {
  if (!isRecord(value) || !Array.isArray(value.keys) || !value.keys.every(isStoreKey))
    throw new Error("stores.list: the answer has no list of keys");
  if (value.kind === SECRET_STORE) return { kind: SECRET_STORE, keys: value.keys };
  if (value.kind === VALUE_STORE && isTextRecord(value.values) && isTextRecord(value.previewValues))
    return { kind: VALUE_STORE, keys: value.keys, values: value.values, previewValues: value.previewValues };
  throw new Error("stores.list: the answer is not a secret or value store");
}

export const httpStores: StoresSource = {
  list: async (cardId) =>
    decodeStoreList(pluginData(await callPluginOpWithPasskey("stores.list", { cardId }))),
  async read(cardId, key) {
    const data = pluginData(await callPluginOpWithPasskey("stores.read", { cardId, key }));
    if (!isRecord(data) || typeof data.value !== "string")
      throw new Error("stores.read: the answer has no value");
    return data.value;
  },
  async set(cardId, key, value, preview) {
    pluginData(await callPluginOpWithPasskey("stores.set", { cardId, key, value, preview }));
  },
  async delete(cardId, key, preview) {
    pluginData(await callPluginOpWithPasskey("stores.delete", { cardId, key, preview }));
  },
  // Passive background check on map load/hover: never prompt for a passkey.
  check: async (input) => decodeEnvCheck(pluginData(await callPluginOp("stores.check", input))),
  async setBindings(cardId, bindings) {
    pluginData(await callPluginOpWithPasskey("stores.set_bindings", { cardId, bindings }));
  },
  consumers: async (cardId, candidate) =>
    decodeConsumers(
      pluginData(
        await callPluginOpWithPasskey(
          "stores.consumers",
          candidate === undefined ? { cardId } : { cardId, candidate },
        ),
      ),
    ),
};

/** The `envBindings` of an app card body, as `stores.set_bindings` writes it. The Worker decoded it on write. */
export function bindingsOf(card: Card): EnvBindings {
  const body = isRecord(card.body) ? card.body : {};
  return isRecord(body.envBindings) ? (body.envBindings as EnvBindings) : {};
}

/** The `allowInPreviews` data of a store card body, as `card.set_data` writes it. */
export interface StoreData {
  readonly allowInPreviews: boolean;
  readonly keys: Readonly<Record<string, { readonly allowInPreviews: boolean }>>;
}

/** Reads the store data of a card body. A missing `allowInPreviews` means true, as the plugin reads it. */
export function storeData(card: Card): StoreData {
  const body = isRecord(card.body) ? card.body : {};
  const keys: Record<string, { readonly allowInPreviews: boolean }> = {};
  if (isRecord(body.keys))
    for (const [key, entry] of Object.entries(body.keys))
      if (isRecord(entry) && typeof entry.allowInPreviews === "boolean")
        keys[key] = { allowInPreviews: entry.allowInPreviews };
  return { allowInPreviews: typeof body.allowInPreviews === "boolean" ? body.allowInPreviews : true, keys };
}

/** Whether previews get `key`: its own setting, else the store's. */
export const allowsPreview = (data: StoreData, key: string) =>
  data.keys[key]?.allowInPreviews ?? data.allowInPreviews;
