// The rule check of a passive read, kept out of `op.ts` so the `/ask` bundle does not take the rule.
import { cardTarget, evaluateRule, type CardId, type Graph, type MemberId } from "@kitshn/core/client";

const viewVerdict = (graph: Graph, viewer: MemberId, cardId: CardId, op: string, now: number) =>
  graph.members.has(viewer) && graph.cards.has(cardId)
    ? evaluateRule(
        graph,
        { caller: viewer, passkey: false, requirements: [{ ...cardTarget(cardId), level: "view", op }] },
        now,
      )
    : null;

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
  return viewVerdict(graph, viewer, cardId, op, now)?.verdict === "run";
}

/**
 * How a metrics panel reads: `open` on open (`canRunPassive`), `load` on Load metrics, or `passkey` on Load metrics
 * straight through `/op/passkey/<op>` (K-1723). Going there first matters: the plain `/op` cookie can expire while the
 * passkey one still holds, and then the plain call fails before the passkey retry.
 */
export type StatsRead = "open" | "load" | "passkey";

export function statsRead(
  graph: Graph,
  viewer: MemberId,
  cardId: CardId,
  op: string,
  now: number,
): StatsRead {
  const verdict = viewVerdict(graph, viewer, cardId, op, now);
  if (verdict?.verdict === "run") return "open";
  return verdict?.verdict === "refuse" && verdict.reason === "missing" && verdict.passkeyHelps
    ? "passkey"
    : "load";
}
