// The `stores` plugin ops of `secret-store` and `value-store` cards (packages/edge/src/v3/plugins/stores.ts), and the
// decoder of their output. A secret store lists key names only; `stores.read` reveals one value.
import type { Card, CardId } from "@kitshn/core/client";
import { isRecord } from "../lib/kernel.ts";
import { callPluginOp, pluginData } from "../lib/op.ts";

export const SECRET_STORE = "secret-store";
export const VALUE_STORE = "value-store";
export const isStoreCard = (card: Card) => card.kind === SECRET_STORE || card.kind === VALUE_STORE;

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

export interface StoresSource {
  readonly list: (cardId: CardId) => Promise<StoreList>;
  readonly read: (cardId: CardId, key: string) => Promise<string>;
  /** `preview: true` sets the preview override value of an existing key. */
  readonly set: (cardId: CardId, key: string, value: string, preview: boolean) => Promise<void>;
  /** `preview: true` deletes only the preview override value. */
  readonly delete: (cardId: CardId, key: string, preview: boolean) => Promise<void>;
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
  list: async (cardId) => decodeStoreList(pluginData(await callPluginOp("stores.list", { cardId }))),
  async read(cardId, key) {
    const data = pluginData(await callPluginOp("stores.read", { cardId, key }));
    if (!isRecord(data) || typeof data.value !== "string")
      throw new Error("stores.read: the answer has no value");
    return data.value;
  },
  async set(cardId, key, value, preview) {
    pluginData(await callPluginOp("stores.set", { cardId, key, value, preview }));
  },
  async delete(cardId, key, preview) {
    pluginData(await callPluginOp("stores.delete", { cardId, key, preview }));
  },
};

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
