// The rule check of a passive read, kept out of `op.ts` so the `/ask` bundle does not take the rule.
import { cardTarget, evaluateRule, type CardId, type Graph, type MemberId } from "@kitshn/core/client";

/**
 * Whether `op` on `cardId` at level `view` runs for `viewer` with no approval and no passkey prompt. A passive read (a
 * badge, metrics on open) runs only then, so opening a panel never files an Ask through an `asks` Wire.
 */
export function canRunPassive(
  graph: Graph,
  viewer: MemberId,
  cardId: CardId,
  op: string,
  now: number,
): boolean {
  if (!graph.members.has(viewer) || !graph.cards.has(cardId)) return false;
  return (
    evaluateRule(
      graph,
      { caller: viewer, passkey: false, requirements: [{ ...cardTarget(cardId), level: "view", op }] },
      now,
    ).verdict === "run"
  );
}
