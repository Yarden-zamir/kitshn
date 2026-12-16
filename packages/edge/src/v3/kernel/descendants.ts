import { cardTarget, roomTarget, inheritanceChain, targetKey, type Graph } from "@kitshn/core";
import type { visibleGraph } from "./state.ts";
/** A visible Room may only be the parent of one visible Card. */
export function visibleDescendants(
  graph: Graph,
  roots: ReadonlySet<string>,
  visible: ReturnType<typeof visibleGraph> | null,
) {
  return [
    ...[...(visible?.rooms ?? graph.rooms.values())].map((room) => roomTarget(room.id)),
    ...[...(visible?.cards ?? graph.cards.values())].map((card) => cardTarget(card.id)),
  ].filter((target) =>
    inheritanceChain(graph, target)
      .slice(1)
      .some((parent) => roots.has(targetKey(parent))),
  );
}
