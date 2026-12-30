import { capabilityConfig, isRecord, type CardId, type Graph, type LeafMember } from "@kitshn/core";

/**
 * The computer that is this machine now, by the token that it got when it joined. undefined: none is, as after Cut off.
 * It stands alone, because the rights of an app need it before the connections to machines load.
 */
export function clientOf(graph: Graph, placeId: CardId): string | undefined {
  const card = graph.cards.get(placeId);
  const machine = card && capabilityConfig(card, "place")?.["machine"];
  const client = isRecord(machine) ? machine["clientId"] : undefined;
  return typeof client === "string" ? client : undefined;
}

/** The computer behind a machine, or behind an agent on it. null: the machine is cut off. false: it is gone. */
export function computerBehind(graph: Graph, { externalId }: LeafMember): string | null | false {
  const machine = externalId.split("/")[0] as CardId;
  return graph.cards.has(machine) && (clientOf(graph, machine) ?? null);
}
