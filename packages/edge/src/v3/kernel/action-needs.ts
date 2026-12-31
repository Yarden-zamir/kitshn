// What a run of an Action needs of whoever starts it by hand, and the keys that it gets. Apart from exec.ts, so that a
// page can ask it too.
import {
  actionOp,
  cardTarget,
  keyRefsOf,
  line,
  said,
  type AskLine,
  type AskNames,
  type Card,
  type CardId,
  type Graph,
  type Requirement,
} from "@kitshn/core";
import { isHttpAction, type RecipeAction } from "../../../../kitshn/src/v3/recipe.ts";
import { readAllNeed } from "../plugins/stores.ts";
import { getsKeys } from "./things.ts";
import { valueKeys } from "../db/store.ts";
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

/** The Actions of an app without Docker (`service()`, before 3.0) ran in its folder, which no command finds any more. */
export const oldServiceProblem = (card: Pick<Card, "capabilities">): string | null =>
  card.capabilities.workload?.config["driver"] === "service"
    ? "This app is from before kitshn 3.0 and runs without Docker, so its Actions do not run any more. Put them into the recipe with cardActions, and deploy that to a card of its own."
    : null;

/** What a store gives at each run, whatever it holds by then. */
export function storeDiffers(sql: SqlStorage, id: string, names: AskNames, it: string): AskLine {
  const held = [...valueKeys(sql, id)].sort();
  const seen = held.every((key) => names.held(id, key, "app") !== undefined);
  const now =
    held.length === 0 ? said`none` : seen ? said`${held}` : said`${held.length} that not everybody here sees`;
  return getsKeys(id, it, names.card(id), now.text);
}
/** The keys that each run of an Action gets, as they are then. `it`: how the line names the Action. */
export function keysDiffer(sql: SqlStorage, action: RecipeAction, names: AskNames, it = "It"): AskLine[] {
  const { secrets = [], headers = {}, body = "" } = action;
  const sent = isHttpAction(action)
    ? [...Object.values(headers), body].flatMap((text) => keyRefsOf(text))
    : [];
  const keys = [...new Set(sent.map(({ key }) => key))];
  return [
    ...(keys.length === 0
      ? []
      : [line.differs(`${it} ${said`sends the keys ${keys}, with what they hold then.`.text}`)]),
    ...secrets.map((id) => storeDiffers(sql, id, names, it)),
  ];
}
