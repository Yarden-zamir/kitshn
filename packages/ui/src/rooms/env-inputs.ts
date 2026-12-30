// What the answer of `stores.check` depends on. The page reads again when `key` changes. No React and no browser here, so
// the test of the kernel counts with the same code how often that is (packages/edge/test/v3-env-check-rate.test.ts).
import {
  isRecord,
  runtimeConfig,
  type Card,
  type CardId,
  type Graph,
  type MemberId,
} from "@kitshn/core/client";
import type { EnvBindings } from "@kitshn/edge/store-env";
import { canRunPassive } from "../lib/passive.ts";
import { appKindOf } from "./app-kind.ts";

/** The `envBindings` of the runtime config of an app card, as `stores.set_bindings` writes it. */
export function bindingsOf(card: Card): EnvBindings {
  const body = runtimeConfig(card) ?? {};
  return isRecord(body.envBindings) ? (body.envBindings as EnvBindings) : {};
}

/** So many changes in a row show at once. Then one read for each `READ_EVERY_MS` takes what changed since. */
const READS_AT_ONCE = 5;
const READ_EVERY_MS = 15 * 60_000;
export interface ReadBudget {
  readonly left: number;
  readonly at: number;
}
export const fullBudget = (now: number): ReadBudget => ({ left: READS_AT_ONCE, at: now });
/**
 * Takes one read from the budget. `wait`: how long until there is one again. So whatever changes the inputs, such as a
 * workflow that writes a token every minute, an open page reads at most 9 times in its first hour and 101 times in a day.
 */
export function takeRead(
  budget: ReadBudget,
  now: number,
): { readonly budget: ReadBudget; readonly wait: number } {
  const left = Math.min(READS_AT_ONCE, budget.left + Math.max(0, now - budget.at) / READ_EVERY_MS);
  // A clock counts in whole milliseconds, so a read that is due to one of them is due.
  if (left < 1 - 1 / READ_EVERY_MS) return { budget, wait: Math.ceil((1 - left) * READ_EVERY_MS) };
  return { budget: { left: Math.max(0, left - 1), at: now }, wait: 0 };
}

export function envInputs(
  graph: Graph,
  state: {
    readonly viewer: MemberId;
    readonly recipeCards?: readonly CardId[] | undefined;
    readonly storesRevision?: string | undefined;
  },
  now: number,
): {
  /** The apps that this viewer may check with no Ask or passkey. */
  readonly cardIds: readonly CardId[];
  readonly key: string;
} {
  const { viewer, storesRevision } = state;
  const recipes = state.recipeCards && new Set(state.recipeCards);
  const cards = [...graph.cards.values()]
    .filter(
      (card) =>
        (!recipes || recipes.has(card.id)) &&
        appKindOf(card) !== null &&
        canRunPassive(graph, viewer, card.id, "stores.check", now),
    )
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  // The server revision covers stored recipes, value edits and the viewer's grants on the sources.
  // Partial snapshots and the demo can also change the app set or bindings locally.
  const key = JSON.stringify([viewer, storesRevision, cards.map((card) => [card.id, bindingsOf(card)])]);
  return { cardIds: cards.map((card) => card.id), key };
}
