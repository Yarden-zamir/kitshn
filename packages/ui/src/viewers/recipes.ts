// The compiled recipes that production deploys store (`deploy.recipe_read`, `deploy.recipe_list` of
// packages/edge/src/v3/kernel/deploy.ts). The map reads this stored copy and never runs repo code.
import type { CardId } from "@kitshn/core/client";
import type { RecipeList } from "@kitshn/edge/reads";
import type { EnvSchema, RecipeSnapshot, StoredRecipe } from "@kitshn/edge/store-env";
import { isRecord } from "../lib/kernel.ts";
import { pluginData } from "../lib/plugin-op.ts";
import { callPluginOpWithPasskey } from "../lib/op-passkey.ts";

export type RecipeRef = { readonly cardId: CardId } | { readonly repoId: string } | { readonly repo: string };

export interface RecipesSource {
  /** The stored recipe, or null when none is stored or the viewer may not read it (the Worker answers alike). */
  readonly read: (ref: RecipeRef) => Promise<StoredRecipe | null>;
  readonly list: () => Promise<RecipeList>;
}

const isSnapshot = (value: unknown): value is RecipeSnapshot =>
  isRecord(value) &&
  isRecord(value.source) &&
  isRecord(value.inputs) &&
  isRecord(value.apps) &&
  isRecord(value.cards);

/** Checks the outer shape only. The Worker owns the output schema (`StoredRecipe` of the recipe context). */
export function decodeStoredRecipe(value: unknown): StoredRecipe {
  if (
    !isRecord(value) ||
    typeof value.repo !== "string" ||
    !isSnapshot(value.current) ||
    !(value.previous === null || isSnapshot(value.previous))
  )
    throw new Error("deploy.recipe_read sent an answer that the map cannot read.");
  return value as unknown as StoredRecipe;
}

export const httpRecipes: RecipesSource = {
  async read(ref) {
    const result = await callPluginOpWithPasskey("deploy.recipe_read", ref, null, { interactive: false });
    if (!result.ok && "error" in result && result.error.code === "not-found") return null;
    return decodeStoredRecipe(pluginData(result));
  },
  async list() {
    const data = pluginData(
      await callPluginOpWithPasskey("deploy.recipe_list", {}, null, { interactive: false }),
    );
    if (!isRecord(data) || !Array.isArray(data.recipes))
      throw new Error("deploy.recipe_list sent an answer that the map cannot read.");
    return data as unknown as RecipeList;
  },
};

/** One app of a stored snapshot: its key, card, plugin and typed env. Fields the map does not read stay `unknown`. */
export interface RecipeApp {
  readonly key: string;
  readonly cardId: string | null;
  readonly fields: Readonly<Record<string, unknown>>;
  readonly env: EnvSchema;
}

/** The apps of a snapshot. The Worker decoded the env when it stored it, so the map reads it as is. */
export function recipeApps(snapshot: RecipeSnapshot): RecipeApp[] {
  return Object.entries(snapshot.apps).map(([key, raw]) => {
    const fields = isRecord(raw) ? raw : {};
    return {
      key,
      cardId: snapshot.cards[key] ?? null,
      fields,
      env: (isRecord(fields.env) ? fields.env : {}) as EnvSchema,
    };
  });
}

/** The app of a card in a stored recipe. */
export const appOfCard = (stored: StoredRecipe, cardId: string): RecipeApp | null =>
  recipeApps(stored.current).find((app) => app.cardId === cardId) ?? null;
