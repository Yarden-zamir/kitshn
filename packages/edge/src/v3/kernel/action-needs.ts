// What a run of an Action needs of whoever starts it by hand. Apart from exec.ts, so that a page can ask it too.
import { actionOp, cardTarget, type Card, type CardId, type Graph, type Requirement } from "@kitshn/core";
import { isHttpAction, type RecipeAction } from "../../../../kitshn/src/v3/recipe.ts";
import { readAllNeed } from "../plugins/stores.ts";
import { httpActionGrants } from "./http-action.ts";
import { PluginError } from "../plugins/contract.ts";

/** The read of every key of each card whose values the process gets (`readAllNeed`), so the rule, Asks and passkeys apply. */
export function storeRequirements(graph: Graph, stores: readonly CardId[]): Requirement[] {
  return stores.map((storeId) => {
    if (!graph.cards.has(storeId)) throw new PluginError("not-found", `No card ${storeId}.`);
    return readAllNeed(storeId);
  });
}

/**
 * What a manual run of the Action `name` of `card` with no params needs: its level, and the read of each key that an
 * `http` Action sends or of each store that a command Action injects.
 */
export function actionRunNeeds(graph: Graph, card: Card, name: string, action: RecipeAction): Requirement[] {
  const own: Requirement = { ...cardTarget(card.id), level: action.level, op: actionOp(name) };
  return isHttpAction(action)
    ? [own, ...httpActionGrants(card.id, action)]
    : [own, ...storeRequirements(graph, (action.secrets ?? []) as CardId[])];
}
