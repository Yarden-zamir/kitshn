// The compiled recipes that production deploys store (docs/internals/deploys.md K-803): `{ current, previous }` per
// GitHub repo id in `plugin_kv`, with an index from each app card to its repo. The map, MCP, agents and
// `kitshn check --server` read them, so nobody runs repo code to see what an app declares.
import { canonicalJson, capabilityConfig, isRecord, previewOf, runtimeConfig } from "@kitshn/core";
import type { Card, CardId } from "@kitshn/core";
import { Schema } from "effect";
import {
  StoredRecipe,
  type RecipeSnapshot,
  type StoredRecipe as StoredRecipeType,
} from "../../../../kitshn/src/v3/context.ts";
import { EnvBindings, EnvSchema, type EnvSchema as EnvSchemaType } from "../../../../kitshn/src/v3/env.ts";
import { PluginError } from "../plugins/contract.ts";
import * as store from "../db/store.ts";
import { recipeNeedsOf, type EnvCheckInput } from "../shared/store-env.ts";

const PreviewStores = Schema.Record(Schema.String, Schema.NullOr(Schema.String));

export const RECIPE_KIND = "deploy-recipe";
export const RECIPE_CARD_KIND = "deploy-recipe-card";

const encode = (value: unknown): ArrayBuffer =>
  new TextEncoder().encode(JSON.stringify(value)).buffer as ArrayBuffer;
const decodeStored = Schema.decodeUnknownOption(Schema.fromJsonString(StoredRecipe));

export function recipeByRepoId(sql: SqlStorage, repoId: string): StoredRecipeType | null {
  const blob = store.getPluginKv(sql, RECIPE_KIND, repoId);
  if (blob === null) return null;
  const decoded = decodeStored(new TextDecoder().decode(blob));
  return decoded._tag === "Some" ? decoded.value : null;
}

/** The stored recipe of a card: its own, or the one of the card that it previews. */
export function recipeByCard(sql: SqlStorage, cardId: CardId): StoredRecipeType | null {
  const card = store.getCard(sql, cardId);
  const key = (card === null ? null : previewOf(card)) ?? cardId;
  const blob = store.getPluginKv(sql, RECIPE_CARD_KIND, key);
  return blob === null ? null : recipeByRepoId(sql, new TextDecoder().decode(blob));
}

/** The stored recipe of an `owner/name`, as it was at its last production deploy. Names compare in lowercase. */
export function recipeByRepo(sql: SqlStorage, repo: string): StoredRecipeType | null {
  const wanted = repo.toLowerCase();
  for (const row of sql
    .exec<{ scope_key: string }>("SELECT scope_key FROM plugin_kv WHERE plugin_kind = ?", RECIPE_KIND)
    .toArray()) {
    const stored = recipeByRepoId(sql, row.scope_key);
    if (stored !== null && stored.repo.toLowerCase() === wanted) return stored;
  }
  return null;
}

/** The app of the recipe that this card runs, and the branch whose workflow deploys it. null: the default branch. */
export function workflowOf(
  sql: SqlStorage,
  cardId: CardId,
): { appKey: string | null; branch: string | null } {
  const card = store.getCard(sql, cardId);
  const named = card && capabilityConfig(card, "workload")?.["appKey"];
  const { cards = {}, apps = {} } = recipeByCard(sql, cardId)?.current ?? {};
  const appKey =
    typeof named === "string" ? named : (Object.entries(cards).find(([, id]) => id === cardId)?.[0] ?? null);
  const app = appKey === null ? undefined : apps[appKey];
  const branch = isRecord(app) ? app["branch"] : null;
  return { appKey, branch: typeof branch === "string" ? branch : null };
}

/** Every card that has a stored recipe. */
export const recipeCards = (sql: SqlStorage): CardId[] =>
  sql
    .exec<{ scope_key: string }>("SELECT scope_key FROM plugin_kv WHERE plugin_kind = ?", RECIPE_CARD_KIND)
    .toArray()
    .map((row) => row.scope_key as CardId);

const RECIPE_MAX_BYTES = 256 * 1024;

export function checkRecipeSize(value: unknown): void {
  if (encode(value).byteLength > RECIPE_MAX_BYTES)
    throw new PluginError("invalid", `A stored recipe holds at most ${RECIPE_MAX_BYTES} bytes.`);
}

/** Rotate history and change only the card indexes affected by this production deploy. */
export function saveRecipe(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  repoId: string,
  repo: string,
  snapshot: RecipeSnapshot,
): StoredRecipeType & { readonly mapChanged: boolean } {
  return storage.transactionSync(() => {
    const { sql } = storage;
    const before = recipeByRepoId(sql, repoId);
    const previous = before?.current ?? null;
    const oldCards = previous?.cards ?? {};
    const owner = new TextEncoder().encode(repoId).buffer as ArrayBuffer;
    // A different repo may have deployed a sibling since our last snapshot.
    const candidates = [...new Set([...Object.values(oldCards), ...Object.values(snapshot.cards)])];
    const owned = new Set(
      sql
        .exec<{ scope_key: string }>(
          "SELECT scope_key FROM plugin_kv WHERE plugin_kind = ? AND scope_key IN (SELECT value FROM json_each(?)) AND blob = ?",
          RECIPE_CARD_KIND,
          JSON.stringify(candidates),
          owner,
        )
        .toArray()
        .map((row) => row.scope_key),
    );
    const kept = Object.fromEntries(
      Object.entries(oldCards).filter(([key, id]) => Object.hasOwn(snapshot.apps, key) && owned.has(id)),
    );
    // An app that this deploy left out runs as it was deployed before.
    const asBefore = Object.keys(kept).filter(
      (key) => !Object.hasOwn(snapshot.cards, key) && Object.hasOwn(previous!.apps, key),
    );
    const current = {
      ...snapshot,
      apps: { ...snapshot.apps, ...Object.fromEntries(asBefore.map((key) => [key, previous!.apps[key]!])) },
      cards: { ...kept, ...snapshot.cards },
    };
    checkRecipeSize(current);
    // The same save again changes nothing, so `previous` stays the version before it.
    const same =
      before?.repo === repo && canonicalJson({ ...current, at: 0 }) === canonicalJson({ ...previous, at: 0 });
    const stored = same ? before : { repoId, repo, current, previous };
    if (!same) store.putPluginKv(sql, RECIPE_KIND, repoId, encode(stored));
    const active = new Set(Object.values(current.cards));
    for (const id of owned) if (!active.has(id)) store.deletePluginKv(sql, RECIPE_CARD_KIND, id);
    for (const id of active) if (!owned.has(id)) store.putPluginKv(sql, RECIPE_CARD_KIND, id, owner);
    // The map uses the compiled apps and card ownership. A fresh deploy timestamp or commit alone
    // needs no reload. Reclaiming a card can change its recipe even when this repo saved identical JSON.
    const mapChanged =
      previous === null ||
      [...active].some((id) => !owned.has(id)) ||
      canonicalJson([previous.apps, previous.cards]) !== canonicalJson([current.apps, current.cards]);
    return { ...stored, mapChanged };
  });
}

export interface CardEnv {
  readonly appKey: string;
  readonly env: EnvSchemaType;
  /** `previews.stores` of the app: a store swapped for another one, or left out, in previews. */
  readonly previewStores: Readonly<Record<string, string | null>>;
  readonly previews: boolean;
  /** The cards of `secrets` whose every key goes to the app, the later winning a key: its vault cards, then itself. */
  readonly secrets: readonly string[];
  /** The `stores` bags of the app: every key of each goes to the app, over the `secrets` cards and the params. */
  readonly stores: readonly string[];
  /** The names of the `KITSHN_<KEY>` params of the last deploy, which win over the `secrets` cards. */
  readonly params: readonly string[];
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((each): each is string => typeof each === "string") : [];

/** The env of the app that deploys to a card (or that it previews), from its stored recipe. */
export function envOfCard(sql: SqlStorage, cardId: CardId): CardEnv | null {
  const stored = recipeByCard(sql, cardId);
  if (stored === null) return null;
  const card = store.getCard(sql, cardId);
  const prodId = (card === null ? null : previewOf(card)) ?? cardId;
  return recipeEnv(stored.current, prodId);
}

function recipeEnv(current: RecipeSnapshot, prodId: string): CardEnv | null {
  const entry = Object.entries(current.cards).find(([, each]) => each === prodId);
  if (entry === undefined) return null;
  const app = current.apps[entry[0]];
  const fields = typeof app === "object" && app !== null ? (app as Record<string, unknown>) : {};
  const decoded = Schema.decodeUnknownOption(EnvSchema)(fields["env"] ?? {});
  const swap = Schema.decodeUnknownOption(PreviewStores)(
    (fields["previews"] as Record<string, unknown> | undefined)?.["stores"] ?? {},
  );
  return {
    appKey: entry[0],
    env: decoded._tag === "Some" ? decoded.value : {},
    previewStores: swap._tag === "Some" ? swap.value : {},
    previews: fields["previews"] !== undefined,
    secrets: fields["secrets"] === undefined ? [] : [...strings(fields["secrets"]), prodId],
    stores: strings(fields["stores"]),
    params: strings(current.params),
  };
}

export function envBindings(card: Parameters<typeof runtimeConfig>[0]) {
  const decoded = Schema.decodeUnknownOption(EnvBindings)(runtimeConfig(card)?.["envBindings"] ?? {});
  return decoded._tag === "Some" ? decoded.value : {};
}

/** Read each recipe once. The card index decides ownership when two repos have deployed the same card. */
export function recipeMap(sql: SqlStorage, cards: readonly Card[]) {
  const visible = new Set<string>(cards.map((card) => card.id));
  const owners = new Map<string, string>();
  const currents = new Map<string, RecipeSnapshot>();
  const decoder = new TextDecoder();
  for (const row of sql.exec<{ plugin_kind: string; scope_key: string; blob: ArrayBuffer }>(
    "SELECT plugin_kind, scope_key, blob FROM plugin_kv WHERE plugin_kind IN (?, ?)",
    RECIPE_KIND,
    RECIPE_CARD_KIND,
  )) {
    if (row.plugin_kind === RECIPE_CARD_KIND) owners.set(row.scope_key, decoder.decode(row.blob));
    else {
      const decoded = decodeStored(decoder.decode(row.blob));
      if (decoded._tag === "Some") currents.set(row.scope_key, decoded.value.current);
    }
  }
  const recipeNeeds = recipeNeedsOf(currents.values(), (id) => visible.has(id));
  function inputs(card: Card): EnvCheckInput | null {
    const prodId = previewOf(card) ?? card.id;
    const owner = owners.get(prodId);
    const current = owner === undefined ? undefined : currents.get(owner);
    if (!current) return null;
    const stored = recipeEnv(current, prodId);
    if (!stored) return null;
    return {
      cardId: card.id,
      appKey: stored.appKey,
      env: stored.env,
      bindings: envBindings(card),
      previewSwap: stored.previewStores,
      previewCard: prodId !== card.id,
      previews: stored.previews,
      given: { params: stored.params, bagged: [] },
      bags: [...stored.secrets, ...stored.stores],
      candidate: null,
    };
  }
  return { recipeNeeds, inputs };
}
