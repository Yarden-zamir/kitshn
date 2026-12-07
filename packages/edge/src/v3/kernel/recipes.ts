// The compiled recipes that production deploys store (docs/internals/deploys.md K-803): `{ current, previous }` per
// GitHub repo id in `plugin_kv`, with an index from each app card to its repo. The map, MCP, agents and
// `kitshn check --server` read them, so nobody runs repo code to see what an app declares.
import type { Card, CardId } from "@kitshn/core";
import { Schema } from "effect";
import {
  StoredRecipe,
  type RecipeSnapshot,
  type StoredRecipe as StoredRecipeType,
} from "../../../../kitshn/src/v3/context.ts";
import { EnvSchema, type EnvSchema as EnvSchemaType } from "../../../../kitshn/src/v3/env.ts";
import * as store from "../db/store.ts";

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
  const body = card !== null && typeof card.body === "object" && card.body !== null ? card.body : {};
  const previewOf = (body as Record<string, unknown>)["previewOf"];
  const key = typeof previewOf === "string" ? previewOf : cardId;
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

/** Every card that has a stored recipe. */
export const recipeCards = (sql: SqlStorage): CardId[] =>
  sql
    .exec<{ scope_key: string }>("SELECT scope_key FROM plugin_kv WHERE plugin_kind = ?", RECIPE_CARD_KIND)
    .toArray()
    .map((row) => row.scope_key as CardId);

/**
 * Stores a production snapshot: the last one becomes `previous`, and every card of it points at the repo. A deploy of
 * some apps only (`--app`) keeps the cards of the other apps that the recipe still has.
 */
export function saveRecipe(
  sql: SqlStorage,
  repoId: string,
  repo: string,
  snapshot: RecipeSnapshot,
): StoredRecipeType {
  const before = recipeByRepoId(sql, repoId);
  const kept = Object.fromEntries(
    Object.entries(before?.current.cards ?? {}).filter(([key]) => Object.hasOwn(snapshot.apps, key)),
  );
  const current: RecipeSnapshot = { ...snapshot, cards: { ...kept, ...snapshot.cards } };
  const stored: StoredRecipeType = { repoId, repo, current, previous: before?.current ?? null };
  store.putPluginKv(sql, RECIPE_KIND, repoId, encode(stored));
  // A card that left the recipe keeps no index row, so it reads no stale env.
  for (const cardId of Object.values(before?.current.cards ?? {}))
    store.deletePluginKv(sql, RECIPE_CARD_KIND, cardId);
  for (const cardId of Object.values(current.cards))
    store.putPluginKv(sql, RECIPE_CARD_KIND, cardId, new TextEncoder().encode(repoId).buffer as ArrayBuffer);
  return stored;
}

export interface CardEnv {
  readonly appKey: string;
  readonly env: EnvSchemaType;
  /** `previews.stores` of the app: a store swapped for another one, or left out, in previews. */
  readonly previewStores: Readonly<Record<string, string | null>>;
}

/** The env of the app that deploys to a card (or that it previews), from its stored recipe. */
export function envOfCard(sql: SqlStorage, cardId: CardId): CardEnv | null {
  const stored = recipeByCard(sql, cardId);
  if (stored === null) return null;
  const card = store.getCard(sql, cardId);
  const previewOf =
    card !== null && typeof card.body === "object" && card.body !== null
      ? (card.body as Record<string, unknown>)["previewOf"]
      : undefined;
  const prodId = typeof previewOf === "string" ? previewOf : cardId;
  const entry = Object.entries(stored.current.cards).find(([, each]) => each === prodId);
  if (entry === undefined) return null;
  const app = stored.current.apps[entry[0]];
  const fields = typeof app === "object" && app !== null ? (app as Record<string, unknown>) : {};
  const decoded = Schema.decodeUnknownOption(EnvSchema)(fields["env"] ?? {});
  const swap = Schema.decodeUnknownOption(PreviewStores)(
    (fields["previews"] as Record<string, unknown> | undefined)?.["stores"] ?? {},
  );
  return {
    appKey: entry[0],
    env: decoded._tag === "Some" ? decoded.value : {},
    previewStores: swap._tag === "Some" ? swap.value : {},
  };
}

/**
 * The `needs` of every stored recipe as card pairs (`app card → the cards of the apps that it needs`), for the map's
 * Links lens. Only pairs whose both cards are in `cards` (what the viewer sees), so it names no hidden card.
 */
export function recipeNeedsMap(sql: SqlStorage, cards: readonly Card[]): Record<string, string[]> {
  const visible = new Set<string>(cards.map((card) => card.id));
  const out: Record<string, string[]> = {};
  for (const row of sql
    .exec<{ blob: ArrayBuffer }>("SELECT blob FROM plugin_kv WHERE plugin_kind = ?", RECIPE_KIND)
    .toArray()) {
    const decoded = decodeStored(new TextDecoder().decode(row.blob));
    if (decoded._tag !== "Some") continue;
    const { apps, cards: cardOf } = decoded.value.current;
    for (const [key, app] of Object.entries(apps)) {
      const from = cardOf[key];
      if (from === undefined || !visible.has(from)) continue;
      const needs = (app as { needs?: { apps?: unknown } } | null)?.needs?.apps;
      if (!Array.isArray(needs)) continue;
      const to = needs.flatMap((dep) => {
        const card = typeof dep === "string" ? cardOf[dep] : undefined;
        return card !== undefined && visible.has(card) && card !== from ? [card] : [];
      });
      if (to.length > 0) out[from] = [...new Set([...(out[from] ?? []), ...to])];
    }
  }
  return out;
}
