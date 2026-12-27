// How `runOn` names machines: for the kernel that picks one, and for the map that shows it.
import { isMachineCard, wholeMap, type Card, type CardId, type Graph, type MemberId } from "./model.ts";

/** The leaf of a machine: the `place` leaf that names its place card. null for `place-edge` and for a non-place. */
export function machineLeaf(graph: Graph, card: Card): MemberId | null {
  if (!isMachineCard(card)) return null;
  for (const member of graph.members.values())
    if (member.kind === "leaf" && member.verifier === "place" && member.externalId === card.id)
      return member.id;
  return null;
}

/**
 * The Member that one entry of a `RunOnTarget` names: its id, the id of a machine's place card, or else its name in
 * any case. A name that two Members share names neither, so a typo never picks a machine by accident.
 */
export function resolveRunOnRef(
  graph: Graph,
  ref: string,
): { readonly member: MemberId } | { readonly problem: string } {
  if (graph.members.has(ref as MemberId)) return { member: ref as MemberId };
  const card = graph.cards.get(ref as CardId);
  const leaf = card === undefined ? null : machineLeaf(graph, card);
  if (leaf !== null) return { member: leaf };
  const wanted = ref.trim().toLowerCase();
  // Whoever wrote the name of a machine has it already. The answer names Members only by their IDs.
  const named = [...wholeMap(graph).members.values()].filter(
    (member) => member.kind !== "identity" && member.name.toLowerCase() === wanted,
  );
  if (named.length === 1) return { member: named[0]!.id };
  return {
    problem:
      named.length === 0
        ? `No Member or machine is named "${ref}".`
        : `${named.length} Members are named "${ref}": name one by its id (${named.map((member) => member.id).join(", ")}).`,
  };
}
